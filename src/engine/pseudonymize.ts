import { createHmac } from "node:crypto";
import { lex } from "../collect/lexer.ts";
import { compareText } from "../model/canonical.ts";
import { splitParent, TABLE_SCOPED_KINDS, type Subject } from "../model/finding.ts";
import type { Matcher, RulePack, ValueSpec } from "../model/rule.ts";
import type { CatalogSnapshot, Expression, Token } from "../model/snapshot.ts";
import { globMatches } from "./match.ts";
import { leaves, listOf } from "./pack.ts";

// Replaces every name a person chose in a snapshot by a pseudonym, so that the snapshot can leave the
// team while an analysis of it still finds the same rules the same number of times. A name the pack
// knows (a value a rule matches, the platform's own data) stays, because a rule could no longer match
// its pseudonym. One map takes each name to its pseudonym, so every reference stays consistent. The
// pseudonym is a prefix and the first 12 hex digits of HMAC-SHA256(key, name); the key is the caller's
// and is never stored here, so a pseudonym cannot be reversed without it.

/** What stays as it is. */
export interface Keep {
  /** Whether a bare name stays. */
  has(name: string): boolean;
  /**
   * The schemas whose every object name is the platform's: the tooling schemas, and every managed
   * schema when the pack ships no inventory. Elsewhere only the names an inventory lists stay.
   */
  platformSchemas: ReadonlySet<string>;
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

/** The identifier words of a piece of SQL text, unquoted. */
function wordsIn(text: string): string[] {
  const words: string[] = [];
  for (const token of lex(text).tokens) {
    const piece = text.slice(token.start, token.end);
    if (token.kind === "identifier" || token.kind === "keyword") words.push(piece);
    else if (token.kind === "quoted-identifier") words.push(unquote(piece));
  }
  return words;
}

function unquote(text: string): string {
  const inner = text.endsWith('"') && text.length > 1 ? text.slice(1, -1) : text.slice(1);
  return inner.replaceAll('""', '"');
}

function valueSpecs(matcher: Matcher): ValueSpec[] {
  return leaves(matcher).flatMap((leaf): ValueSpec[] => {
    if ("privilege" in leaf) return [leaf.privilege.role];
    if ("subject-kind" in leaf || "exposed-schema" in leaf) return [];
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
  for (const inventory of pack.inventories ?? []) {
    for (const subject of inventory.objects) {
      for (const text of [subject.schema, subject.name, subject.signature]) {
        if (text === null) continue;
        exact.add(text);
        wordsIn(text).forEach((word) => exact.add(word));
      }
      for (const part of subject.parent?.split(/[.:]/) ?? []) exact.add(part);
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
    platformSchemas: new Set(hasInventory ? platform.tooling_schemas : platform.managed_schemas),
    schemaListSetting: platform.exposed_schemas_setting,
  };
}

/** Every string of a value, and the identifier words in it, leaving out token streams. */
function addStrings(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    out.add(value);
    wordsIn(value).forEach((word) => out.add(word));
  } else if (Array.isArray(value)) {
    for (const item of value) addStrings(item, out);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) if (key !== "tokens") addStrings(item, out);
  }
}

/** Every string of each object that sits in one of the schemas, wherever it nests. */
function namesInSchemas(value: unknown, schemas: ReadonlySet<string>, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) namesInSchemas(item, schemas, out);
  } else if (typeof value === "object" && value !== null) {
    const schema = (value as { schema?: unknown }).schema;
    if (typeof schema === "string" && schemas.has(schema)) addStrings(value, out);
    for (const item of Object.values(value)) namesInSchemas(item, schemas, out);
  }
}

/**
 * One function per field of a row: a field added to the snapshot model without a function here does
 * not compile, so no name-bearing field is silently missed. `same` marks a field that holds no name.
 */
type Fields<T> = { [F in keyof T]-?: (value: T[F], row: T) => T[F] };

function mapRow<T extends object>(row: T, fields: Fields<T>): T {
  const out = {} as T;
  for (const field of Object.keys(fields) as (keyof T)[])
    out[field] = fields[field](row[field], row);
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
  const kept = new Set<string>(snapshot.extensions.map((extension) => extension.name));
  namesInSchemas(snapshot, keep.platformSchemas, kept);
  const cache = new Map<string, string>();
  const name = (value: string): string => {
    if (value === "" || keep.has(value) || kept.has(value)) return value;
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

  const renamed = (piece: string, quoted: boolean): string => {
    const raw = quoted ? unquote(piece) : piece;
    const made = name(raw);
    return made === raw ? piece : made;
  };

  /** SQL text such as a type or an argument list: names rewritten, literals dropped. */
  const text = (value: string): string => {
    const { tokens, exceeded } = lex(value);
    if (exceeded) return name(value);
    let out = "";
    let at = 0;
    tokens.forEach((token, index) => {
      out += value.slice(at, token.start);
      at = token.end;
      const piece = value.slice(token.start, token.end);
      const dotted = [tokens[index - 1], tokens[index + 1]].some(
        (next) => next !== undefined && value.slice(next.start, next.end) === ".",
      );
      if (token.kind === "identifier" || (token.kind === "keyword" && dotted)) {
        out += renamed(piece, false);
      } else if (token.kind === "quoted-identifier") out += renamed(piece, true);
      else if (token.kind === "string") out += "''";
      else out += piece;
    });
    return out + value.slice(at);
  };

  const tokens = (stream: Token[]): Token[] =>
    stream.map((token, index) => {
      const dotted = [stream[index - 1], stream[index + 1]].some(
        (next) => next?.t === "punctuation" && next.v === ".",
      );
      if (token.t !== "identifier" && !(token.t === "keyword" && dotted)) return token;
      const quoted = token.t === "identifier" && token.v.length >= 2 && token.v.startsWith('"');
      const made = renamed(token.v, quoted);
      return made === token.v ? token : { ...token, t: "identifier", v: made };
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
      ? `${name(schema)}.${name(value.slice(schema.length + 1))}`
      : name(value);
  /** A grant's object name: `table.column` for a column. */
  const grantName = (on: string, value: string): string => {
    if (on !== "column") return name(value);
    const dot = value.indexOf(".");
    return dot < 0 ? name(value) : `${name(value.slice(0, dot))}.${name(value.slice(dot + 1))}`;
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
        const on = row.kind === "grant" ? (row.parent?.split(":")[0] ?? "") : "";
        return grantName(on, v);
      },
      signature: nullable(text),
      parent: (v, row) => (v === null ? null : parentOf(row, v)),
    });
  const routineRef = (value: { schema: string; name: string; signature: string }) =>
    mapRow(value, { schema: name, name, signature: text });
  /** A setting's name, part by part: the pack's own parts stay, a custom setting's do not. */
  const settingName = (value: string): string => value.split(".").map(name).join(".");
  const setting = (value: Item<"database_settings">) =>
    mapRow(value, { name: settingName, database: nullable(name), value: settingValue });
  const tableRef = (value: { schema: string; table: string }) =>
    mapRow(value, { schema: name, table: name });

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
        name,
        kind: same,
        owner: name,
        rls_enabled: same,
        rls_forced: same,
        replica_identity: same,
        extension: same,
        partitions: same,
        definition: nullable(expression),
        columns: list((column) =>
          mapRow(column, {
            name,
            type: text,
            default: nullable(expression),
            generated: nullable(expression),
          }),
        ),
      }),
    ),
    constraints: list((row) =>
      mapRow(row, {
        schema: name,
        table: name,
        name,
        kind: same,
        definition: expression,
        references: nullable(tableRef),
      }),
    ),
    policies: list((row) =>
      mapRow(row, {
        schema: name,
        table: name,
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
        name,
        signature: text,
        kind: same,
        language: same,
        security_definer: same,
        owner: name,
        search_path: (path) => (path === null ? null : path.map(name)),
        result_type: text,
        body: nullable(expression),
        extension: same,
      }),
    ),
    triggers: list((row) =>
      mapRow(row, {
        schema: name,
        table: name,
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
        name: (v, grant) => grantName(grant.on, v),
        signature: nullable(text),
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
        name,
        signature: nullable(text),
        granted: same,
      }),
    ),
    database_settings: list(setting),
    dependencies: list((row) => mapRow(row, { from: subject, to: subject })),
    comments: list((row) => mapRow(row, { on: subject, length_bucket: same })),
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
  return mapped;
}
