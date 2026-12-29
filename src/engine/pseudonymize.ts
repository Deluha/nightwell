import { createHmac } from "node:crypto";
import { lex, type LexToken } from "../collect/lexer.ts";
import { compareText } from "../model/canonical.ts";
import { splitParent, TABLE_SCOPED_KINDS, type Subject } from "../model/finding.ts";
import type { Matcher, RulePack, ValueSpec } from "../model/rule.ts";
import { SHIM_KEY_PATTERN, SHIM_KEY_PREFIX, SHIM_MARKER_PATTERN } from "../model/shim.ts";
import type { CatalogSnapshot, Expression, Token } from "../model/snapshot.ts";
import { loadShims } from "../shims/load.ts";
import { printedType } from "../shims/sql.ts";
import { RELATION_INTRODUCERS } from "./facts.ts";
import { globMatches } from "./match.ts";
import { leaves, listOf } from "./pack.ts";

// Replaces every name a person chose in a snapshot by a pseudonym, so that the snapshot can leave the
// team while an analysis of it still finds the same rules the same number of times. A name the pack
// knows stays, because a rule could no longer match its pseudonym: a value a rule matches, the
// platform's own data, and the names of the extensions. What an inventory lists stays by position
// only: a relation, a routine or a grant keeps its own name when (schema, name) is an inventory pair
// or its schema is a platform schema, and so do the columns of such a relation, the signature and the
// result type of such a routine, and a name after `schema .` in SQL text. The same word elsewhere is a
// person's name. One map takes each name to its pseudonym, so every reference stays consistent. The
// pseudonym is a prefix and the first 12 hex digits of HMAC-SHA256(key, name); the key is the
// caller's and is never stored here, so a pseudonym cannot be reversed without it. A keyword is renamed
// where it is the name of an object or of an argument that the snapshot holds, which a first pass
// collects.

/** What stays as it is. */
export interface Keep {
  /** Whether a bare name stays. */
  has(name: string): boolean;
  /**
   * The schemas whose every object name is the platform's: the tooling schemas, and every managed
   * schema when the pack ships no inventory. Elsewhere only the names an inventory lists stay.
   */
  platformSchemas: ReadonlySet<string>;
  /** Whether an inventory lists an object of this name in this schema. */
  listed(schema: string, name: string): boolean;
  /** The setting whose kept value is a list of schema names. */
  schemaListSetting: string;
}

const PREFIX = "p_";
const HEX_LENGTH = 12;
/** What PostgreSQL itself names, whichever database: schemas, a role every database has, and types. */
const BUILT_IN_NAMES: ReadonlySet<string> = new Set([
  "public",
  "pg_catalog",
  "information_schema",
  "current_setting",
  ...[
    "bigint int integer smallint real numeric decimal money oid name char varchar bpchar text bytea",
    "bool boolean date time timetz timestamp timestamptz interval uuid json jsonb xml inet cidr",
    "macaddr bit varbit tsvector tsquery void trigger event_trigger fdw_handler record internal",
    "cstring anyelement anyarray anyrange regclass regproc regprocedure regtype regrole",
    "regnamespace regconfig",
  ].flatMap((line) => line.split(" ")),
]);
/** A reserved prefix of PostgreSQL's own roles and catalogs, and the `$user` of a search path. */
const isBuiltIn = (name: string): boolean =>
  BUILT_IN_NAMES.has(name) || name.startsWith("pg_") || name.startsWith("$");

function unquote(text: string): string {
  const inner = text.endsWith('"') && text.length > 1 ? text.slice(1, -1) : text.slice(1);
  return inner.replaceAll('""', '"');
}

function valueSpecs(matcher: Matcher): ValueSpec[] {
  return leaves(matcher).flatMap((leaf): ValueSpec[] => {
    if ("privilege" in leaf) return [leaf.privilege.role];
    if ("subject-kind" in leaf || "exposed-schema" in leaf) return [];
    // A code rule's values name SDK members and packages, nothing a database holds.
    if (
      "sdk-factory" in leaf ||
      "sdk-call" in leaf ||
      "sdk-argument" in leaf ||
      "imports-package" in leaf ||
      "environment-name" in leaf ||
      "url-literal" in leaf ||
      "request-header" in leaf ||
      "literal-prefix" in leaf ||
      "project-path" in leaf ||
      "declares-type" in leaf ||
      // A configuration key is no name of the database.
      "config-key" in leaf
    ) {
      return [];
    }
    return Object.values(leaf) as ValueSpec[];
  });
}

/** The names a loaded pack keeps: its rules' values, its platform data and its inventories' identities. */
export function keepFromPack(pack: RulePack): Keep {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  const globs: string[] = [];
  // A qualified value `a.b` keeps `a` and `b`; a wildcard part keeps what it matches, a part of only
  // wildcards keeps nothing.
  const addPart = (part: string, kind: "exact" | "prefix" | "glob"): void => {
    if (part.replaceAll(/[*?]/g, "") === "") return;
    if (kind === "glob" || /[*?]/.test(part)) globs.push(part);
    else if (kind === "prefix") prefixes.push(part);
    else exact.add(part);
  };
  const addSpec = (spec: ValueSpec): void => {
    const kind = "exact" in spec ? "exact" : "prefix" in spec ? "prefix" : "glob";
    const values = listOf(
      "exact" in spec ? spec.exact : "prefix" in spec ? spec.prefix : spec.glob,
    );
    for (const value of values) {
      const parts = value.split(".");
      parts.forEach((part, index) => {
        addPart(part, index === parts.length - 1 ? kind : "exact");
      });
    }
  };
  for (const rule of pack.rules) {
    for (const matcher of [rule.match, rule.applies_when]) {
      if (matcher !== undefined) valueSpecs(matcher).forEach(addSpec);
    }
  }
  const platform = pack.manifest.platform;
  for (const name of [
    ...platform.managed_schemas,
    ...platform.tooling_schemas,
    ...platform.signature.schemas,
    ...platform.signature.roles,
    ...platform.exposed_schemas_default,
    ...platform.exposed_schemas_setting.split("."),
  ]) {
    exact.add(name);
  }
  const pairs = new Set<string>();
  for (const inventory of pack.inventories ?? []) {
    for (const subject of inventory.objects) {
      if (subject.schema !== null) {
        exact.add(subject.schema);
        pairs.add(JSON.stringify([subject.schema, subject.name]));
      }
      const parts =
        subject.parent === null ||
        (subject.kind !== "grant" && subject.kind !== "default-privilege")
          ? null
          : splitParent(subject.parent, subject.kind);
      if (parts !== null) exact.add(parts[1]);
    }
    for (const grant of inventory.database_grants) exact.add(grant.grantee);
  }
  const hasInventory = (pack.inventories ?? []).length > 0;
  return {
    has: (name) =>
      isBuiltIn(name) ||
      exact.has(name) ||
      prefixes.some((prefix) => name.startsWith(prefix)) ||
      globs.some((glob) => globMatches(glob, name)),
    listed: (schema, name) => pairs.has(JSON.stringify([schema, name])),
    platformSchemas: new Set(hasInventory ? platform.tooling_schemas : platform.managed_schemas),
    schemaListSetting: platform.exposed_schemas_setting,
  };
}

/** A function's declaration in a shim's SQL: its schema, its name and its argument list. */
const DECLARATION = /^create or replace function ([a-z0-9_]+)\.([a-z0-9_]+)\(([^()]*)\)/gm;

/**
 * The signature texts each function of `listed` can have, by `[schema, name]`: the types of its
 * declaration alone, and after the argument names, both as the catalog prints them.
 */
function shimSignatures(
  listed: readonly string[],
  sql: ReadonlyMap<string, string>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const names = new Set(listed.map((one) => one.slice(0, one.indexOf("("))));
  const made = new Map<string, Set<string>>();
  for (const script of sql.values()) {
    for (const [, schema = "", name = "", list = ""] of script.matchAll(DECLARATION)) {
      if (!names.has(`${schema}.${name}`)) continue;
      const args = list === "" ? [] : list.split(",").map((one) => one.trim().split(" "));
      const types = args.map(([, type = ""]) => printedType(type));
      const named = args.map(([argument = ""], at) => `${argument} ${types[at] ?? ""}`);
      made.set(JSON.stringify([schema, name]), new Set([types.join(", "), named.join(", ")]));
    }
  }
  return made;
}

/** Multi-word built-in types, which start with a word that could also be an argument name. */
const MULTI_WORD_TYPE: Readonly<Record<string, ReadonlySet<string>>> = {
  double: new Set(["precision"]),
  character: new Set(["varying"]),
  bit: new Set(["varying"]),
  timestamp: new Set(["with", "without"]),
  time: new Set(["with", "without"]),
  interval: new Set(["year", "month", "day", "hour", "minute", "second", "to"]),
};

/**
 * The argument names of a routine signature: the first word of each top-level comma segment, after an
 * optional mode, when more words follow and the segment is not a multi-word built-in type.
 */
export function argumentNames(signature: string): string[] {
  const { tokens, exceeded } = lex(signature);
  if (exceeded) return [];
  const names: string[] = [];
  let segment: string[] = [];
  let depth = 0;
  const finish = (): void => {
    const words = segment;
    segment = [];
    while (words.length > 0 && MODES.has((words[0] ?? "").toLowerCase())) words.shift();
    const [first, second] = words;
    if (first === undefined || second === undefined) return;
    if (MULTI_WORD_TYPE[first.toLowerCase()]?.has(second.toLowerCase())) return;
    names.push(first);
  };
  tokens.forEach((token, index) => {
    const piece = signature.slice(token.start, token.end);
    if (token.kind === "punctuation" && (piece === "(" || piece === "[")) depth++;
    else if (token.kind === "punctuation" && (piece === ")" || piece === "]")) depth--;
    else if (token.kind === "punctuation" && piece === "," && depth === 0) finish();
    else if (depth === 0 && token.kind === "quoted-identifier") segment.push(unquote(piece));
    else if (depth === 0 && (token.kind === "identifier" || token.kind === "keyword")) {
      const around = [tokens[index - 1], tokens[index + 1]].some(
        (next) => next !== undefined && signature.slice(next.start, next.end) === ".",
      );
      segment.push(around ? "" : piece);
    }
  });
  finish();
  return names.filter((word) => word !== "");
}
const MODES: ReadonlySet<string> = new Set(["in", "out", "inout", "variadic"]);

/**
 * One function per field of a row: a field added to the snapshot model without a function here does
 * not compile, so no name-bearing field is silently missed. `same` marks a field that holds no name.
 */
type Fields<T> = { [F in keyof T]-?: (value: T[F], row: T) => T[F] };

function mapRow<T extends object>(row: T, fields: Fields<T>): T {
  const out = {} as T;
  for (const field of Object.keys(fields) as (keyof T)[]) {
    // An optional field an older snapshot lacks stays absent.
    if (Object.hasOwn(row, field)) out[field] = fields[field](row[field], row);
  }
  return out;
}

type Item<K extends keyof CatalogSnapshot> = CatalogSnapshot[K] extends readonly (infer R)[]
  ? R
  : never;

const same = <V>(value: V): V => value;

/**
 * A copy of the snapshot with every name that `keep` does not hold replaced by its pseudonym under `key`.
 * The label is dropped; lists are re-sorted, so their order tells nothing of the names.
 */
export function pseudonymize(
  snapshot: CatalogSnapshot,
  keep: Keep,
  key: Uint8Array,
): CatalogSnapshot {
  // A keyword is a name only where the snapshot says so: the first pass collects what it replaced.
  const first = mapSnapshot(snapshot, keep, key, { names: new Set(), routines: new Set() });
  return mapSnapshot(snapshot, keep, key, first.found).mapped;
}

/** What the first pass replaced: every name, and the names of routines among them. */
interface Found {
  names: Set<string>;
  routines: Set<string>;
}

function mapSnapshot(
  snapshot: CatalogSnapshot,
  keep: Keep,
  key: Uint8Array,
  user: Found,
): { mapped: CatalogSnapshot; found: Found } {
  // What the shipped shims create is no user data, and recognising them needs their names.
  const { shims, sql } = loadShims();
  const versions = new Map(shims.map(({ id, version }) => [id, version]));
  const marker = new RegExp(SHIM_MARKER_PATTERN);
  const created = shims.flatMap(({ objects }) => objects);
  const kept = new Set<string>([
    ...snapshot.extensions.map((extension) => extension.name),
    ...created.filter(({ kind }) => kind === "role" || kind === "schema").map(({ name }) => name),
  ]);
  /** `schema.name` of each table and function a shim creates. */
  const shimObjects = new Set(created.map(({ name }) => name.split("(")[0] ?? ""));
  const signatures = shimSignatures(
    created.filter(({ kind }) => kind === "function").map(({ name }) => name),
    sql,
  );
  /** Whether a signature is, to the letter, one the shim's function has: it then holds no user text. */
  const asShipped = (schema: string, of: string, signature: string): boolean =>
    signatures.get(JSON.stringify([schema, of]))?.has(signature) === true;
  const userKey = new RegExp(SHIM_KEY_PATTERN);
  /** Whether a number is written as the tool writes one, from 1 to `most`: it can carry no text. */
  const within = (digits: string, most: number): boolean =>
    String(Number(digits)) === digits && Number(digits) >= 1 && Number(digits) <= most;
  /** A shipped shim's marker, of the shipped version or an older one. */
  const isShipped = (value: string): boolean => {
    const [, id = "", version = ""] = value.split(":");
    return marker.test(value) && within(version, versions.get(id) ?? 0);
  };
  // The stand-in's keys are numbered from 1, so none is past the unique constraints its table has.
  const uniques = new Map<string, number>();
  for (const { schema, table, kind } of snapshot.constraints) {
    const at = JSON.stringify([schema, table]);
    if (kind === "unique") uniques.set(at, (uniques.get(at) ?? 0) + 1);
  }
  const found: Found = { names: new Set(), routines: new Set() };
  const cache = new Map<string, string>();
  const name = (value: string): string => {
    if (value === "" || keep.has(value) || kept.has(value)) return value;
    found.names.add(value);
    let made = cache.get(value);
    if (made === undefined) {
      made = PREFIX + createHmac("sha256", key).update(value).digest("hex").slice(0, HEX_LENGTH);
      cache.set(value, made);
    }
    return made;
  };

  const nullable =
    <V>(map: (value: V) => V) =>
    (value: V | null): V | null =>
      value === null ? null : map(value);
  const list =
    <V>(map: (value: V) => V) =>
    (values: readonly V[]): V[] =>
      values
        .map((value) => map(value))
        .map((value) => [JSON.stringify(value), value] as const)
        .sort((a, b) => compareText(a[0], b[0]))
        .map(([, value]) => value);

  /** Whether the platform's own object is `name` in `schema`, so that it stays as it is. */
  const platformOwn = (schema: string | null, value: string): boolean =>
    schema !== null &&
    (keep.platformSchemas.has(schema) ||
      keep.listed(schema, value) ||
      shimObjects.has(`${schema}.${value}`));
  /** Whether an inventory or a platform schema makes a function the platform's. */
  const inventoried = (schema: string, value: string): boolean =>
    keep.platformSchemas.has(schema) || keep.listed(schema, value);
  /** Whether a function's signature stays in clear: of a shim's own, only the declared one does. */
  const signatureOwn = (schema: string | null, value: string, signature: string): boolean =>
    schema !== null && (inventoried(schema, value) || asShipped(schema, value, signature));
  /** A name in a schema: it stays where it is the platform's own. */
  const nameIn = (schema: string | null, value: string): string =>
    platformOwn(schema, value) ? value : name(value);

  const renamed = (piece: string, quoted: boolean): string => {
    const raw = quoted ? unquote(piece) : piece;
    const made = name(raw);
    return made === raw ? piece : made;
  };
  /** A keyword the snapshot uses as the name of an object or an argument. */
  const keywordName = (piece: string, call: boolean, after: string | undefined): string => {
    const word = piece.toLowerCase();
    // The words that introduce a relation steer the analysis, so they are never renamed.
    if (RELATION_INTRODUCERS.has(word)) return piece;
    // A keyword called bare is a function of the language, unless a routine of that name was
    // replaced; after an introducer it is a relation, so a call is not meant.
    const isCall = call && !RELATION_INTRODUCERS.has(after?.toLowerCase() ?? "");
    if (!(isCall ? user.routines : user.names).has(word)) return piece;
    const made = name(word);
    return made === word ? piece : made;
  };

  /** SQL text such as a type or an argument list: names rewritten, literals and comments dropped. */
  const text = (value: string): string => {
    const { tokens, exceeded } = lex(value);
    if (exceeded) return name(value);
    let out = "";
    let at = 0;
    tokens.forEach((token, index) => {
      out += value.slice(at, token.start);
      at = token.end;
      const piece = value.slice(token.start, token.end);
      const pieceAt = (at: LexToken | undefined): string | undefined =>
        at === undefined ? undefined : value.slice(at.start, at.end);
      const dotted = [pieceAt(tokens[index - 1]), pieceAt(tokens[index + 1])].includes(".");
      const word = token.kind === "quoted-identifier" ? unquote(piece) : piece;
      const owner = pieceAt(tokens[index - 2]);
      const own =
        (token.kind === "identifier" ||
          token.kind === "keyword" ||
          token.kind === "quoted-identifier") &&
        pieceAt(tokens[index - 1]) === "." &&
        owner !== undefined &&
        platformOwn(tokens[index - 2]?.kind === "quoted-identifier" ? unquote(owner) : owner, word);
      if (own) out += piece;
      else if (token.kind === "identifier") out += renamed(piece, false);
      else if (token.kind === "keyword") {
        const call = pieceAt(tokens[index + 1]) === "(";
        out += dotted
          ? renamed(piece, false)
          : keywordName(piece, call, pieceAt(tokens[index - 1]));
      } else if (token.kind === "quoted-identifier") out += renamed(piece, true);
      else if (token.kind === "string") out += "''";
      else if (token.kind === "comment") out += " ";
      else out += piece;
    });
    return out + value.slice(at);
  };

  /** Whether a token opens an argument list. */
  const called = (next: Token | undefined): boolean => next?.t === "punctuation" && next.v === "(";

  const tokens = (stream: Token[]): Token[] =>
    stream.map((token, index) => {
      const dotted = [stream[index - 1], stream[index + 1]].some(
        (next) => next?.t === "punctuation" && next.v === ".",
      );
      if (token.t !== "identifier" && token.t !== "keyword") return token;
      const quoted = token.t === "identifier" && token.v.length >= 2 && token.v.startsWith('"');
      const before = stream[index - 2];
      if (
        stream[index - 1]?.t === "punctuation" &&
        stream[index - 1]?.v === "." &&
        before !== undefined &&
        platformOwn(
          before.v.startsWith('"') ? unquote(before.v) : before.v,
          quoted ? unquote(token.v) : token.v,
        )
      )
        return token;
      const made =
        token.t === "keyword" && !dotted
          ? keywordName(token.v, called(stream[index + 1]), stream[index - 1]?.v)
          : renamed(token.v, quoted);
      if (made === token.v) return token;
      return { ...token, t: token.t === "keyword" ? "keyword" : "identifier", v: made };
    });
  const expression = (value: Expression): Expression => ({ tokens: tokens(value.tokens) });
  const settingValue = (value: Expression, row: { name: string }): Expression => {
    if (row.name !== keep.schemaListSetting) return value;
    return {
      tokens: value.tokens.map((token) =>
        token.t === "kept-string"
          ? {
              ...token,
              v: token.v
                .split(",")
                .map((part) => name(part.trim()))
                .join(","),
            }
          : token,
      ),
    };
  };

  /** A table's qualified name, as the `parent` of what hangs on it. */
  const qualified = (schema: string | null, value: string): string =>
    schema !== null && value.startsWith(`${schema}.`)
      ? `${name(schema)}.${nameIn(schema, value.slice(schema.length + 1))}`
      : name(value);
  const columns = new Map(
    snapshot.relations.map((relation) => [
      JSON.stringify([relation.schema, relation.name]),
      new Set(relation.columns.map((column) => column.name)),
    ]),
  );
  /**
   * The two parts of a column grant's `table.column` name. Either part may hold a dot: the relations
   * the snapshot lists say where it splits, and null says they do not settle it.
   */
  const columnParts = (schema: string | null, value: string): [string, string] | null => {
    const all: [string, string][] = [];
    for (let at = value.indexOf("."); at >= 0; at = value.indexOf(".", at + 1)) {
      all.push([value.slice(0, at), value.slice(at + 1)]);
    }
    const fitting = all.filter(([table, column]) => {
      const held = columns.get(JSON.stringify([schema, table]));
      return held !== undefined && (!column.includes(".") || held.has(column));
    });
    const [only, ...more] = fitting.length === 0 ? all : fitting;
    return only !== undefined && more.length === 0 ? only : null;
  };
  /** Whether a grant or privilege is on an object that stays: a schema or a database never does. */
  const grantOwn = (on: string, schema: string | null, value: string): boolean => {
    if (on === "schema" || on === "database") return false;
    if (on !== "column" || !value.includes(".")) return platformOwn(schema, value);
    const table = columnParts(schema, value)?.[0];
    return table !== undefined && platformOwn(schema, table);
  };
  /** A grant's object name: `table.column` for a column; a column of a kept table stays. */
  const grantName = (on: string, schema: string | null, value: string): string => {
    if (grantOwn(on, schema, value)) return value;
    if (on !== "column") return name(value);
    const parts = columnParts(schema, value);
    return parts === null ? name(value) : `${name(parts[0])}.${name(parts[1])}`;
  };
  const grantSignature = (on: string, row: { schema: string | null; name: string }, v: string) =>
    grantOwn(on, row.schema, row.name) && signatureOwn(row.schema, row.name, v) ? v : text(v);

  /** Whether a subject's own name is the platform's, so that its name and signature stay. */
  const subjectOwn = (row: Subject): boolean => {
    const { kind, schema, parent } = row;
    if (schema === null || kind === "extension" || kind === "default-privilege") return false;
    if (kind === "role-setting" || kind === "user-mapping") return false;
    if (kind === "constraint" || kind === "policy" || kind === "trigger") return false;
    if (TABLE_SCOPED_KINDS.includes(kind)) {
      return (
        parent !== null &&
        parent.startsWith(`${schema}.`) &&
        platformOwn(schema, parent.slice(schema.length + 1))
      );
    }
    if (kind === "grant") return grantOwn((parent ?? "").split(":")[0] ?? "", schema, row.name);
    return platformOwn(schema, row.name);
  };

  const parentOf = (row: Subject, parent: string): string => {
    if (TABLE_SCOPED_KINDS.includes(row.kind)) return qualified(row.schema, parent);
    if (row.kind === "role-setting") return settingName(parent);
    if (row.kind === "grant" || row.kind === "default-privilege") {
      const parts = splitParent(parent, row.kind);
      if (parts === null) return name(parent);
      const [first, grantee, privilege] = parts;
      return `${row.kind === "grant" ? first : name(first)}:${name(grantee)}:${privilege}`;
    }
    return name(parent);
  };
  const subject = (value: Subject): Subject =>
    mapRow(value, {
      kind: same,
      schema: nullable(name),
      name: (v, row) => {
        if (row.kind === "extension" || row.kind === "default-privilege") return v;
        if (row.kind === "grant") {
          return grantName((row.parent ?? "").split(":")[0] ?? "", row.schema, v);
        }
        return subjectOwn(row) ? v : name(v);
      },
      signature: (v, row) => {
        if (v === null) return null;
        return subjectOwn(row) && signatureOwn(row.schema, row.name, v) ? v : text(v);
      },
      parent: (v, row) => (v === null ? null : parentOf(row, v)),
    });
  /** A routine as a trigger names it: its signature stays with a routine that is the platform's. */
  const routineRef = (value: { schema: string; name: string; signature: string }) =>
    mapRow(value, {
      schema: name,
      name: (v, row) => nameIn(row.schema, v),
      signature: (v, row) => (signatureOwn(row.schema, row.name, v) ? v : text(v)),
    });
  /** A setting's name, part by part: the pack's own parts stay, a custom setting's do not. */
  const settingName = (value: string): string => value.split(".").map(name).join(".");
  const setting = (value: Item<"database_settings">) =>
    mapRow(value, { name: settingName, database: nullable(name), value: settingValue });
  const tableRef = (value: { schema: string; table: string }) =>
    mapRow(value, { schema: name, table: (v, row) => nameIn(row.schema, v) });

  const labelName = (value: string, row: Item<"security_labels">): string => {
    const schema = row.schema;
    const prefix = [schema, schema?.replaceAll('"', '""')]
      .flatMap((candidate) => (candidate === null || candidate === undefined ? [] : [candidate]))
      .flatMap((candidate) => [`${candidate}.`, `"${candidate}".`])
      .find((candidate) => value.startsWith(candidate));
    if (schema === null || prefix === undefined) return value.split(".").map(name).join(".");
    return `${name(schema)}.${value.slice(prefix.length).split(".").map(name).join(".")}`;
  };

  const mapped = mapRow(snapshot, {
    schema_version: same,
    header: (header) =>
      mapRow(header, {
        tool_version: same,
        server_version_num: same,
        created_at: same,
        label: () => null,
        tls: same,
        connecting_role: same,
        platform_host: same,
        confidential: same,
      }),
    coverage: same,
    redaction: same,
    schemas: list((row) => mapRow(row, { name, owner: name, extension: same })),
    roles: list((row) =>
      mapRow(row, {
        name,
        superuser: same,
        bypass_rls: same,
        can_login: same,
        member_of: list(name),
        settings: list(setting),
      }),
    ),
    relations: list((row) =>
      mapRow(row, {
        schema: name,
        name: (v, row) => nameIn(row.schema, v),
        kind: same,
        owner: name,
        rls_enabled: same,
        rls_forced: same,
        replica_identity: same,
        extension: same,
        partitions: same,
        definition: nullable(expression),
        columns: (columns, relation) =>
          list((column: Item<"relations">["columns"][number]) =>
            mapRow(column, {
              name: (v) => (platformOwn(relation.schema, relation.name) ? v : name(v)),
              type: text,
              default: nullable(expression),
              generated: nullable(expression),
            }),
          )(columns),
      }),
    ),
    constraints: list((row) =>
      mapRow(row, {
        schema: name,
        table: (v, row) => nameIn(row.schema, v),
        name: (v, row) =>
          shimObjects.has(`${row.schema}.${row.table}`) &&
          userKey.test(v) &&
          within(
            v.slice(SHIM_KEY_PREFIX.length),
            uniques.get(JSON.stringify([row.schema, row.table])) ?? 0,
          )
            ? v
            : name(v),
        kind: same,
        definition: expression,
        references: nullable(tableRef),
      }),
    ),
    policies: list((row) =>
      mapRow(row, {
        schema: name,
        table: (v, row) => nameIn(row.schema, v),
        name,
        command: same,
        permissive: same,
        roles: list(name),
        using: nullable(expression),
        with_check: nullable(expression),
      }),
    ),
    routines: list((row) =>
      mapRow(row, {
        schema: name,
        name: (v, row) => {
          const made = nameIn(row.schema, v);
          if (made !== v) found.routines.add(v.toLowerCase());
          return made;
        },
        signature: (v, row) => {
          if (signatureOwn(row.schema, row.name, v)) return v;
          for (const word of argumentNames(v)) name(word);
          return text(v);
        },
        kind: same,
        language: same,
        security_definer: same,
        owner: name,
        search_path: (path) => (path === null ? null : path.map(name)),
        result_type: (v, row) => (inventoried(row.schema, row.name) ? v : text(v)),
        body: nullable(expression),
        extension: same,
      }),
    ),
    triggers: list((row) =>
      mapRow(row, {
        schema: name,
        table: (v, row) => nameIn(row.schema, v),
        name,
        routine: routineRef,
        definition: expression,
        enabled: same,
      }),
    ),
    event_triggers: list((row) =>
      mapRow(row, { name, event: same, routine: routineRef, enabled: same }),
    ),
    grants: list((row) =>
      mapRow(row, {
        on: same,
        schema: nullable(name),
        name: (v, grant) => grantName(grant.on, grant.schema, v),
        signature: (v, grant) => (v === null ? null : grantSignature(grant.on, grant, v)),
        grantor: name,
        grantee: name,
        privilege: same,
        grantable: same,
      }),
    ),
    default_privileges: list((row) =>
      mapRow(row, {
        role: name,
        schema: nullable(name),
        object_type: same,
        grantee: name,
        privilege: same,
        grantable: same,
      }),
    ),
    publications: list((row) =>
      mapRow(row, {
        name,
        owner: name,
        all_tables: same,
        tables: list(tableRef),
        schemas: list(name),
      }),
    ),
    extensions: list((row) => mapRow(row, { name: same, version: same, schema: name })),
    privileges: list((row) =>
      mapRow(row, {
        role: name,
        on: same,
        schema: name,
        name: (v, row) => grantName(row.on, row.schema, v),
        signature: (v, row) => (v === null ? null : grantSignature(row.on, row, v)),
        granted: same,
      }),
    ),
    database_settings: list(setting),
    dependencies: list((row) => mapRow(row, { from: subject, to: subject })),
    // Only a shipped shim's marker is kept: any other id or version is text of the database's own.
    comments: list((row) =>
      mapRow(row, {
        on: subject,
        length_bucket: same,
        shim: (v) => (typeof v === "string" && isShipped(v) ? v : null),
      }),
    ),
    cron_jobs: list((row) =>
      mapRow(row, {
        name,
        schedule: same,
        active: same,
        command: nullable(expression),
        over_cap: same,
      }),
    ),
    vault_secrets: list((row) => mapRow(row, { name })),
    queues: list((row) => mapRow(row, { name, unlogged: same, partitioned: same })),
    buckets: list((row) => mapRow(row, { id: name, name, public: same })),
    platform_migrations: same,
    foreign_servers: list((row) => mapRow(row, { name, wrapper: name, handler_extension: same })),
    user_mappings: list((row) => mapRow(row, { server: name, role: name })),
    security_labels: list((row) =>
      mapRow(row, {
        provider: same,
        object_type: same,
        schema: nullable(name),
        name: labelName,
      }),
    ),
  });
  return { mapped, found };
}
