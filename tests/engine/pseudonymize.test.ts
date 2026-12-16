import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { analyze } from "../../src/engine/analyze.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { RELATION_INTRODUCERS } from "../../src/engine/facts.ts";
import {
  argumentNames,
  keepFromPack,
  pseudonymize,
  type Keep,
} from "../../src/engine/pseudonymize.ts";
import { parseSnapshot } from "../../src/model/parse.ts";
import type { RulePack } from "../../src/model/rule.ts";
import type { CatalogSnapshot, Token } from "../../src/model/snapshot.ts";
import { SNAPSHOT_VARIANTS } from "../snapshots/paths.ts";

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
/** The pseudonym of a name under KEY. */
const pseudonym = (name: string): string =>
  `p_${createHmac("sha256", KEY).update(name).digest("hex").slice(0, 12)}`;
/** The keys whose values name a kind, a command or a setting of PostgreSQL, never an object. */
const KIND_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "on",
  "command",
  "privilege",
  "granted",
  "object_type",
  "language",
  "replica_identity",
  "provider",
  "schedule",
  "event",
  "enabled",
  "t",
  // Parts a snapshot keeps as they are, whatever the names.
  "header",
  "coverage",
  "redaction",
]);

/** A token list without calls of the language (a keyword before `(`), but with any relation. */
function dropCalls(value: unknown[]): unknown[] {
  return value.filter((item, at) => {
    const next = value[at + 1];
    const before = value[at - 1];
    // After an introducer such a keyword is a relation, so it is kept for the check.
    if (
      typeof before === "object" &&
      before !== null &&
      "v" in before &&
      typeof before.v === "string" &&
      RELATION_INTRODUCERS.has(before.v)
    )
      return true;
    const isKeyword =
      typeof item === "object" && item !== null && "t" in item && item.t === "keyword";
    return !(
      isKeyword &&
      typeof next === "object" &&
      next !== null &&
      "v" in next &&
      next.v === "("
    );
  });
}

/** The strings and token values of a snapshot that can hold a name, with the words in each. */
function valuesOf(snapshot: unknown): { whole: string[]; words: Set<string> } {
  const whole: string[] = [];
  const words = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      whole.push(value);
      words.add(value);
      for (const word of value.match(/[A-Za-z0-9_-]+/g) ?? []) words.add(word);
    } else if (Array.isArray(value)) dropCalls(value).forEach(walk);
    else if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) if (!KIND_KEYS.has(key)) walk(item);
    }
  };
  walk(snapshot);
  return { whole, words };
}

/** Whether a name occurs in the values, as a whole word or, if it has other characters, as text. */
function occurs(name: string, values: ReturnType<typeof valuesOf>): boolean {
  return /^[A-Za-z0-9_-]+$/.test(name)
    ? values.words.has(name)
    : values.whole.some((value) => value.includes(name));
}

let pack: RulePack;
let keep: Keep;
beforeAll(() => {
  pack = loadRulePack();
  keep = keepFromPack(pack);
});

const load = (major: 17 | 15): CatalogSnapshot =>
  parseSnapshot(readFileSync(SNAPSHOT_VARIANTS[major].snapshot, "utf8"));

/**
 * The names a person chose in a snapshot: those of objects that no inventory lists and no platform
 * schema holds, and the argument names of such routines, less the names that stay by design (the
 * pack's, an extension's, and those of the platform's own objects and their columns and arguments).
 */
function chosenNames(snapshot: CatalogSnapshot): string[] {
  const own = (schema: string | null, name: string): boolean =>
    schema !== null && (keep.platformSchemas.has(schema) || keep.listed(schema, name));
  const chosen = new Set<string>();
  const stays = new Set<string>(snapshot.extensions.map((extension) => extension.name));
  for (const schema of snapshot.schemas) chosen.add(schema.name);
  for (const role of snapshot.roles) chosen.add(role.name);
  for (const relation of snapshot.relations) {
    const into = own(relation.schema, relation.name) ? stays : chosen;
    into.add(relation.name);
    relation.columns.forEach((column) => into.add(column.name));
  }
  for (const row of [...snapshot.constraints, ...snapshot.policies, ...snapshot.triggers]) {
    chosen.add(row.name);
    (own(row.schema, row.table) ? stays : chosen).add(row.table);
  }
  for (const routine of snapshot.routines) {
    const into = own(routine.schema, routine.name) ? stays : chosen;
    into.add(routine.name);
    argumentNames(routine.signature).forEach((name) => into.add(name));
    if (into === stays) routine.result_type.match(/[A-Za-z0-9_]+/g)?.forEach((n) => stays.add(n));
  }
  for (const row of [
    ...snapshot.event_triggers,
    ...snapshot.publications,
    ...snapshot.cron_jobs,
    ...snapshot.vault_secrets,
    ...snapshot.queues,
    ...snapshot.foreign_servers,
  ]) {
    chosen.add(row.name);
  }
  for (const bucket of snapshot.buckets) [bucket.id, bucket.name].forEach((n) => chosen.add(n));
  return [...chosen].filter((name) => name !== "" && !keep.has(name) && !stays.has(name)).sort();
}

/** What an analysis counts: the rule ids with their counts, the severity and category counts, the gaps. */
function summary(snapshot: CatalogSnapshot, rules: RulePack) {
  const report = analyze(snapshot, rules);
  const count = (values: string[]) =>
    Object.fromEntries(
      [...new Set(values)].sort().map((v) => [v, values.filter((x) => x === v).length]),
    );
  return {
    rules: count(report.findings.map((f) => f.rule_id)),
    severities: count(report.findings.map((f) => f.severity)),
    categories: count(report.findings.map((f) => f.category)),
    gaps: report.coverage,
    platform: report.platform,
  };
}

describe.each([17, 15] as const)("a pseudonymized PostgreSQL %i snapshot", (major) => {
  test("analyses to the same rules, counts and gaps as the original", () => {
    const original = load(major);
    const shared = pseudonymize(original, keep, KEY);
    expect(summary(shared, pack)).toEqual(summary(original, pack));
    expect(Object.keys(summary(original, pack).rules).length).toBeGreaterThan(10);
  });

  test("holds no name a person chose", () => {
    const original = load(major);
    const names = chosenNames(original);
    expect(names).toEqual(expect.arrayContaining(["cellars"]));
    const values = valuesOf(pseudonymize(original, keep, KEY));
    expect(names.filter((name) => occurs(name, values))).toEqual([]);
    for (const name of ["on_auth_user_created", "cellar_photos_public_read"]) {
      expect(occurs(name, values)).toBe(false);
    }
  });

  test("a user schema and a user table named like a platform one are replaced", () => {
    const shared = pseudonymize(load(major), keep, KEY);
    expect(shared.schemas.map((schema) => schema.name)).not.toContain("private");
    expect(shared.relations.filter((r) => r.name === "objects").map((r) => r.schema)).toEqual([
      "storage",
    ]);
    expect(occurs("auth_audit", valuesOf(shared))).toBe(false);
  });

  test("is deterministic for a key, differs for another, and parses", () => {
    const original = load(major);
    const first = JSON.stringify(pseudonymize(original, keep, KEY));
    expect(JSON.stringify(pseudonymize(original, keep, KEY))).toBe(first);
    expect(JSON.stringify(pseudonymize(original, keep, OTHER_KEY))).not.toBe(first);
    expect(() => parseSnapshot(first)).not.toThrow();
  });
});

describe("what stays", () => {
  test("a name the pack uses stays, a name a person chose does not", () => {
    const shared = pseudonymize(load(17), keep, KEY);
    expect(shared.roles.map((role) => role.name)).toEqual(
      expect.arrayContaining(["anon", "authenticated", "service_role"]),
    );
    expect(shared.schemas.map((schema) => schema.name)).toEqual(
      expect.arrayContaining(["auth", "public", "storage"]),
    );
    expect(shared.schemas.map((schema) => schema.name)).not.toContain("app_private");
    expect(shared.schemas.map((schema) => schema.name)).not.toContain("private");
    expect(shared.header.label).toBeNull();
  });

  test("a pseudonym is a prefix and 12 hex digits, one per name", () => {
    const shared = pseudonymize(load(17), keep, KEY);
    const names = shared.vault_secrets.map((secret) => secret.name);
    expect(names).toEqual([expect.stringMatching(/^p_[0-9a-f]{12}$/)]);
    expect(shared.buckets.map((b) => b.id)).toEqual(shared.buckets.map((b) => b.name));
  });

  test("keeping every name changes nothing but the order of lists and the label", () => {
    const original = load(17);
    const all: Keep = { ...keep, has: () => true };
    const same = pseudonymize(original, all, KEY);
    const normal = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        const items = value.map(normal);
        const isTokens = items.some(
          (item) => typeof item === "object" && item !== null && "t" in item,
        );
        return isTokens
          ? items
          : items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      }
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, normal(v)]),
      );
    };
    const sorted = (s: CatalogSnapshot) => normal({ ...s, header: { ...s.header, label: null } });
    expect(sorted(same)).toEqual(sorted(original));
  });
});

describe("keywords and the platform's own objects", () => {
  /** The fixture with a user table, a routine and a grant whose names are keywords. */
  function injected(): CatalogSnapshot {
    const snapshot = load(17);
    const tooling = [...keep.platformSchemas][0] ?? "";
    const base = snapshot.relations.find((relation) => relation.schema === "public");
    const routine = snapshot.routines.find((row) => row.schema === "public");
    if (base === undefined || routine === undefined) throw new Error("fixture changed");
    const column = (name: string) => ({ name, type: "text", default: null, generated: null });
    snapshot.relations.push(
      { ...base, name: "location", columns: [column("content"), column("owner")] },
      { ...base, schema: tooling, name: "tooling_table", columns: [column("id")] },
    );
    snapshot.routines.push({
      ...routine,
      name: "acme_lookup",
      signature: "location text, password text",
      result_type: "SETOF location",
      body: {
        tokens: ["select", "content", "from", "location", "where", "owner", "="].map((v) => ({
          t: v === "=" ? ("operator" as const) : ("keyword" as const),
          v,
        })),
      },
    });
    snapshot.grants.push({
      on: "table",
      schema: tooling,
      name: "tooling_table",
      signature: null,
      grantor: "postgres",
      grantee: "acme_deployer",
      privilege: "SELECT",
      grantable: false,
    });
    return snapshot;
  }

  test("a keyword that names an object or an argument is replaced, and consistently", () => {
    const shared = pseudonymize(injected(), keep, KEY);
    const table = shared.relations.find(
      (relation) => relation.schema === "public" && relation.columns.length === 2,
    );
    const routine = shared.routines.find(
      (row) => row.schema === "public" && row.result_type.startsWith("SETOF p_"),
    );
    const grant = shared.grants.find((row) => row.name === "tooling_table");
    const values = valuesOf([table, routine, grant]);
    expect(values.words.size).toBeGreaterThan(10);
    for (const name of ["location", "content", "password", "owner", "acme_deployer"]) {
      expect(occurs(name, values)).toBe(false);
    }
    const made = table?.name ?? "";
    expect(made).toMatch(/^p_[0-9a-f]{12}$/);
    expect(routine?.result_type).toBe(`SETOF ${made}`);
    const body = routine?.body?.tokens.map((token) => token.v) ?? [];
    expect(body[3]).toBe(made);
    const columns = table?.columns.map((column) => column.name) ?? [];
    expect(columns).toEqual(expect.arrayContaining([body[1], body[5]]));
    expect(body[0]).toBe("select");
  });

  test("a user column named like a relation introducer leaves that keyword unrenamed", () => {
    const snapshot = injected();
    const table = snapshot.relations.find((relation) => relation.name === "location");
    const routine = snapshot.routines.find((row) => row.name === "acme_lookup");
    if (table === undefined || routine === undefined) throw new Error("fixture changed");
    table.columns.push({ name: "table", type: "text", default: null, generated: null });
    routine.body = {
      tokens: ["create", "table", "location"].map((v) => ({ t: "keyword" as const, v })),
    };
    const shared = pseudonymize(snapshot, keep, KEY);
    const made = shared.routines.find((row) => row.body?.tokens.length === 3);
    const columns = shared.relations.flatMap((relation) => relation.columns.map((c) => c.name));
    expect(columns).not.toContain("table");
    expect(made?.body?.tokens.map((token) => token.v)[1]).toBe("table");
  });

  test("renaming a keyword leaves the analysis as it was", () => {
    const snapshot = load(17);
    const base = snapshot.relations.find((relation) => relation.schema === "public");
    const routine = snapshot.routines.find((row) => row.schema === "public");
    if (base === undefined || routine === undefined) throw new Error("fixture changed");
    const column = (name: string) => ({ name, type: "text", default: null, generated: null });
    const word = (t: "keyword" | "identifier" | "punctuation", v: string) => ({ t, v });
    snapshot.relations.push({
      ...base,
      name: "acme_items",
      columns: [column("position"), column("into")],
    });
    snapshot.routines.push({
      ...routine,
      name: "acme_fn",
      search_path: ["public", "extensions"],
      body: {
        tokens: [
          word("keyword", "select"),
          word("keyword", "position"),
          word("punctuation", "("),
          word("identifier", "a"),
          word("keyword", "in"),
          word("identifier", "b"),
          word("punctuation", ")"),
          word("keyword", "insert"),
          word("keyword", "into"),
          word("identifier", "acme_items"),
        ],
      },
    });
    const shared = pseudonymize(snapshot, keep, KEY);
    expect(summary(shared, pack)).toEqual(summary(snapshot, pack));
  });

  /** A snapshot with a table whose columns are the given words, and a body of a routine. */
  function withBody(columns: string[], body: [Token["t"], string][], extra = "acme_fn") {
    const snapshot = load(17);
    const base = snapshot.relations.find((relation) => relation.schema === "public");
    const routine = snapshot.routines.find((row) => row.schema === "public");
    if (base === undefined || routine === undefined) throw new Error("fixture changed");
    const column = (name: string) => ({ name, type: "text", default: null, generated: null });
    snapshot.relations.push({ ...base, name: "acme_items", columns: columns.map(column) });
    snapshot.routines.push({
      ...routine,
      name: extra,
      signature: "",
      search_path: ["public", "extensions"],
      body: { tokens: body.map(([t, v]) => ({ t, v })) },
    });
    return snapshot;
  }

  test("a column named like a relation introducer leaves the analysis as it was", () => {
    const body: [Token["t"], string][] = [
      ["keyword", "insert"],
      ["keyword", "into"],
      ["identifier", "extensions"],
      ["punctuation", "."],
      ["identifier", "acme_log"],
      ["punctuation", "("],
      ["identifier", "a"],
      ["punctuation", ")"],
      ["keyword", "values"],
      ["punctuation", "("],
      ["identifier", "b"],
      ["punctuation", ")"],
    ];
    const snapshot = withBody(["into", "references"], body);
    const shared = pseudonymize(snapshot, keep, KEY);
    const routine = shared.routines.find((row) => row.name === pseudonym("acme_fn"));
    expect(routine?.body?.tokens.map((token) => token.v)).toContain("into");
    expect(summary(shared, pack)).toEqual(summary(snapshot, pack));
    const fk = withBody(
      ["references"],
      [
        ["keyword", "references"],
        ["identifier", "extensions"],
        ["punctuation", "."],
        ["identifier", "acme_log"],
        ["punctuation", "("],
        ["identifier", "a"],
        ["punctuation", ")"],
      ],
    );
    const sharedFk = pseudonymize(fk, keep, KEY);
    expect(summary(sharedFk, pack)).toEqual(summary(fk, pack));
  });

  test("a bare call of a keyword that names a replaced routine is renamed with it", () => {
    const snapshot = withBody(
      ["acme_a"],
      [
        ["keyword", "select"],
        ["keyword", "label"],
        ["punctuation", "("],
        ["redacted-string", "''"],
        ["punctuation", ")"],
      ],
      "acme_caller",
    );
    const label = snapshot.routines.find((row) => row.schema === "public");
    if (label === undefined) throw new Error("fixture changed");
    snapshot.routines.push({ ...label, name: "label", signature: "x text", body: null });
    const shared = pseudonymize(snapshot, keep, KEY);
    const caller = shared.routines.find((r) => r.name === pseudonym("acme_caller"));
    const call = caller?.body?.tokens[1];
    expect(shared.routines.map((r) => r.name)).toContain(pseudonym("label"));
    expect(call).toEqual({ t: "keyword", v: pseudonym("label") });
    expect(JSON.stringify(caller?.body)).not.toContain("label");
    expect(summary(shared, pack)).toEqual(summary(snapshot, pack));
  });

  test("a keyword-named relation after an introducer is renamed, not read as a call", () => {
    const snapshot = withBody(
      ["acme_a"],
      [
        ["keyword", "insert"],
        ["keyword", "into"],
        ["keyword", "label"],
        ["punctuation", "("],
        ["identifier", "acme_a"],
        ["punctuation", ")"],
        ["keyword", "values"],
        ["punctuation", "("],
        ["identifier", "acme_b"],
        ["punctuation", ")"],
      ],
      "acme_writer",
    );
    const base = snapshot.relations.find((relation) => relation.schema === "public");
    if (base === undefined) throw new Error("fixture changed");
    snapshot.relations.push({ ...base, name: "label" });
    const shared = pseudonymize(snapshot, keep, KEY);
    const writer = shared.routines.find((r) => r.name === pseudonym("acme_writer"));
    expect(writer?.body?.tokens[2]).toEqual({ t: "keyword", v: pseudonym("label") });
    expect(occurs("label", valuesOf(shared))).toBe(false);
    expect(summary(shared, pack)).toEqual(summary(snapshot, pack));
  });

  test("a keyword call stays when a column, not a routine, has the name", () => {
    const snapshot = withBody(
      ["filter"],
      [
        ["keyword", "select"],
        ["keyword", "filter"],
        ["punctuation", "("],
        ["identifier", "acme_b"],
        ["punctuation", ")"],
      ],
      "acme_caller",
    );
    const shared = pseudonymize(snapshot, keep, KEY);
    const caller = shared.routines.find((r) => r.name === pseudonym("acme_caller"));
    expect(caller?.body?.tokens[1]).toEqual({ t: "keyword", v: "filter" });
  });

  test("a platform schema's own objects stay, the grantee on them does not", () => {
    const tooling = [...keep.platformSchemas][0] ?? "";
    const shared = pseudonymize(injected(), keep, KEY);
    expect(shared.relations.map((relation) => relation.name)).toContain("tooling_table");
    expect(shared.grants.some((grant) => grant.name === "tooling_table")).toBe(true);
    expect(shared.grants.some((grant) => grant.schema === tooling)).toBe(true);
  });

  test("splits a signature into argument names", () => {
    expect(argumentNames("location text, password text")).toEqual(["location", "password"]);
    expect(argumentNames("IN a int, OUT b double precision, VARIADIC c text[]")).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(argumentNames("double precision, character varying, numeric(10, 2), public.t")).toEqual(
      [],
    );
    expect(argumentNames('"My Arg" timestamp with time zone, text')).toEqual(["My Arg"]);
  });
});
