import { describe, expect, test } from "vitest";
import { extractFacts } from "../../src/engine/facts.ts";
import { subjectDisplay } from "../../src/model/finding.ts";
import type { Fact, SubjectFacts } from "../../src/model/facts.ts";
import { Redactor } from "../../src/collect/redact.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { emptySnapshot, policy, relation, routine, toks } from "./build.ts";

const options = { exposedSchemas: ["public"], managedSchemas: ["auth", "ext"], toolingSchemas: [] };

function run(patch: Partial<CatalogSnapshot>, opts = options) {
  return extractFacts({ ...emptySnapshot(), ...patch }, opts);
}

function find(subjects: SubjectFacts[], kind: string, name: string): SubjectFacts {
  const found = subjects.find((s) => s.subject.kind === kind && s.subject.name === name);
  if (found === undefined) throw new Error(`no ${kind} ${name}`);
  return found;
}

const pairs = (facts: Fact[]): string[] =>
  facts.map((f) => `${f.kind} ${f.value} ${f.source} ${f.confidence} ${f.target}`);

describe("subjects and their facts", () => {
  test("policy", () => {
    const base = run({
      policies: [
        policy("public", "t", "p", "( auth . uid ( ) = x . y )", {
          roles: ["public", "authenticated"],
          with_check: toks("K:select current_setting ( S:request.jwt.claims )"),
        }),
      ],
    });
    const p = find(base.subjects, "policy", "p");
    expect(p.subject).toEqual({
      kind: "policy",
      schema: "public",
      name: "p",
      signature: null,
      parent: "public.t",
    });
    expect(pairs(p.facts)).toEqual([
      "calls-routine auth.uid token-stream certain static",
      "in-schema public catalog-dependency certain static",
      "names-role authenticated catalog-dependency certain static",
      "reads-setting request.jwt.claims token-stream certain static",
      "references-relation public.t catalog-dependency certain static",
      "references-relation x.y token-stream certain static",
    ]);
    expect(p.exposed).toBe(false);
  });

  test("column, column-default, view, privileges and exposure", () => {
    const base = run({
      relations: [
        relation("public", "t", {
          columns: [
            { name: "a", type: "auth.kind[]", default: toks("gen ( )"), generated: null },
            { name: "b", type: "numeric(10,2)", default: null, generated: toks("auth . f ( )") },
            { name: "c", type: '"My S"."T"', default: null, generated: null },
            { name: "d", type: "timestamp with time zone", default: null, generated: null },
            { name: "e", type: "pg_catalog.int4", default: null, generated: null },
          ],
        }),
        relation("public", "v", { kind: "view", definition: toks("K:select ext . g ( )") }),
        relation("public", "m", { kind: "materialized-view", definition: toks("K:select 1") }),
        relation("public", "f", { kind: "foreign-table" }),
        relation("public", "pt", { kind: "partitioned-table" }),
        relation("public", "s", { kind: "sequence" }),
        relation("other", "o"),
      ],
      privileges: [
        {
          role: "anon",
          on: "relation",
          schema: "public",
          name: "t",
          signature: null,
          granted: ["SELECT", "INSERT"],
        },
        {
          role: "anon",
          on: "schema",
          schema: "public",
          name: "public",
          signature: null,
          granted: ["USAGE"],
        },
      ],
    });
    const t = find(base.subjects, "table", "t");
    expect(t.exposed).toBe(true);
    expect(pairs(t.facts)).toEqual([
      "in-schema public catalog-dependency certain static",
      "privilege anon:INSERT catalog-dependency certain static",
      "privilege anon:SELECT catalog-dependency certain static",
    ]);
    expect(find(base.subjects, "table", "o").exposed).toBe(false);
    expect(find(base.subjects, "table", "pt").subject.kind).toBe("table");
    expect(base.subjects.some((s) => s.subject.name === "s")).toBe(false);
    expect(pairs(find(base.subjects, "column", "a").facts)).toEqual([
      "references-type auth.kind catalog-dependency certain static",
    ]);
    expect(pairs(find(base.subjects, "column", "b").facts)).toEqual([
      "calls-routine auth.f token-stream certain static",
    ]);
    expect(pairs(find(base.subjects, "column", "c").facts)).toEqual([
      "references-type My S.T catalog-dependency certain static",
    ]);
    expect(find(base.subjects, "column", "d").facts).toEqual([]);
    expect(find(base.subjects, "column", "e").facts).toEqual([]);
    expect(find(base.subjects, "column-default", "a").subject.parent).toBe("public.t");
    expect(pairs(find(base.subjects, "view", "v").facts)).toContain(
      "calls-routine ext.g token-stream certain static",
    );
    expect(find(base.subjects, "materialized-view", "m").exposed).toBe(true);
    expect(find(base.subjects, "foreign-table", "f").exposed).toBe(true);
    // Only the callers that can hold a call produce call entries; a generated column is one.
    expect(base.calls.map((c) => `${c.caller.kind}:${c.callee}`)).toEqual([
      "column:auth.f",
      "view:ext.g",
    ]);
  });

  test("constraint, trigger and function", () => {
    const base = run({
      constraints: [
        {
          schema: "public",
          table: "t",
          name: "fk",
          kind: "foreign-key",
          definition: toks("K:foreign K:key ( a ) K:references auth . users ( id )"),
          references: { schema: "auth", table: "users" },
        },
        {
          schema: "public",
          table: "t",
          name: "ck",
          kind: "check",
          definition: toks("( auth . uid ( ) = a )"),
          references: null,
        },
      ],
      triggers: [
        {
          schema: "auth",
          table: "users",
          name: "trg",
          routine: { schema: "public", name: "h", signature: "" },
          definition: toks(
            "K:create K:trigger trg K:on auth . users K:execute K:function public . h ( )",
          ),
          enabled: true,
        },
      ],
      routines: [
        routine("public", "f", "x . role ( ) public . t ( ) K:into public . t ( a ) bare ( )", {
          signature: "a integer",
          search_path: ["public", "extensions"],
        }),
        routine("public", "no_body", null),
      ],
      privileges: [
        {
          role: "anon",
          on: "function",
          schema: "public",
          name: "f",
          signature: "a integer",
          granted: ["EXECUTE"],
        },
        {
          role: "anon",
          on: "schema",
          schema: "public",
          name: "public",
          signature: null,
          granted: ["USAGE"],
        },
      ],
    });
    const fk = find(base.subjects, "constraint", "fk");
    expect(pairs(fk.facts)).toEqual([
      "in-schema public catalog-dependency certain static",
      "references-relation auth.users catalog-dependency certain static",
      "references-relation auth.users token-stream certain static",
    ]);
    expect(pairs(find(base.subjects, "constraint", "ck").facts)).toContain(
      "calls-routine auth.uid token-stream certain static",
    );
    const trg = find(base.subjects, "trigger", "trg");
    expect(trg.subject.schema).toBe("auth");
    expect(pairs(trg.facts)).toEqual([
      "calls-routine public.h catalog-dependency certain static",
      "calls-routine public.h token-stream certain static",
      "in-schema auth catalog-dependency certain static",
      "references-relation auth.users catalog-dependency certain static",
      "references-relation auth.users token-stream certain static",
    ]);
    const f = find(base.subjects, "function", "f");
    expect(f.subject.signature).toBe("a integer");
    expect(f.exposed).toBe(true);
    expect(pairs(f.facts)).toEqual([
      // x.role is a call even though role is a keyword elsewhere; the same text with a keyword.
      "calls-routine extensions.bare token-stream possible static",
      "calls-routine public.bare token-stream possible static",
      "calls-routine public.t token-stream probable static",
      "calls-routine x.role token-stream probable static",
      "in-schema public catalog-dependency certain static",
      "privilege anon:EXECUTE catalog-dependency certain static",
      "references-relation public.t token-stream probable static",
    ]);
  });

  test("keyword as a name, longer chains and no search path", () => {
    const base = run({
      routines: [
        routine("public", "k", "auth . K:role ( ) K:new . id a . b . c ( ) bare ( ) x . * K:old"),
      ],
    });
    expect(pairs(find(base.subjects, "function", "k").facts)).toEqual([
      "calls-routine auth.role token-stream probable static",
      "in-schema public catalog-dependency certain static",
      "references-relation a.b token-stream probable static",
      "references-relation new.id token-stream probable static",
    ]);
  });

  test("quoted identifiers match the catalog name", () => {
    const base = run({
      routines: [routine("public", "q", '"Mixed" . "Fn""x" ( )')],
    });
    expect(pairs(find(base.subjects, "function", "q").facts)).toContain(
      'calls-routine Mixed.Fn"x token-stream probable static',
    );
  });

  test("current_setting reads a kept string, also qualified, and not a redacted one", () => {
    const base = run({
      routines: [
        routine(
          "public",
          "s",
          "current_setting ( S:a.b ) pg_catalog . current_setting ( S:c.d ) current_setting ( R:1-7 ) current_setting ( x )",
        ),
      ],
    });
    const settings = find(base.subjects, "function", "s").facts.filter(
      (f) => f.kind === "reads-setting",
    );
    expect(settings.map((f) => f.value)).toEqual(["a.b", "c.d"]);
  });

  test("dynamic tokens give possible, dynamic facts", () => {
    const base = run({
      routines: [
        routine(
          "public",
          "d",
          "K:execute K:select~ auth~ .~ uid~ (~ )~ current_setting~ (~ S:z~ ) bare~ ( )",
          {
            search_path: ["public"],
          },
        ),
        routine("public", "d2", "x . y ( ) x~ . y~"),
      ],
    });
    expect(
      pairs(find(base.subjects, "function", "d").facts).filter((p) => !p.startsWith("in-")),
    ).toEqual([
      "calls-routine auth.uid token-stream possible dynamic",
      "calls-routine public.bare token-stream possible dynamic",
      "reads-setting z token-stream possible dynamic",
    ]);
    // A static and a dynamic occurrence of one fact settle on the static one.
    expect(pairs(find(base.subjects, "function", "d2").facts)).toContain(
      "calls-routine x.y token-stream probable static",
    );
  });

  test("grants, default privileges, role settings, extensions, publication tables", () => {
    const base = run({
      grants: [
        {
          on: "table",
          schema: "public",
          name: "t",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "SELECT",
          grantable: false,
        },
        {
          on: "function",
          schema: "public",
          name: "f",
          signature: "a integer",
          grantor: "g",
          grantee: "anon",
          privilege: "EXECUTE",
          grantable: false,
        },
        {
          on: "schema",
          schema: null,
          name: "public",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "USAGE",
          grantable: false,
        },
        {
          on: "schema",
          schema: null,
          name: "auth",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "USAGE",
          grantable: false,
        },
        {
          on: "column",
          schema: "public",
          name: "t.c",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "SELECT",
          grantable: false,
        },
        {
          on: "database",
          schema: null,
          name: "db",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "CONNECT",
          grantable: false,
        },
        {
          on: "table",
          schema: "auth",
          name: "users",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "SELECT",
          grantable: false,
        },
        {
          on: "table",
          schema: "public",
          name: "owned",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "SELECT",
          grantable: false,
        },
        {
          on: "column",
          schema: "public",
          name: "owned.c",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "SELECT",
          grantable: false,
        },
        {
          on: "function",
          schema: "public",
          name: "ownedfn",
          signature: "",
          grantor: "g",
          grantee: "anon",
          privilege: "EXECUTE",
          grantable: false,
        },
        {
          on: "table",
          schema: "pg_catalog",
          name: "x",
          signature: null,
          grantor: "g",
          grantee: "anon",
          privilege: "SELECT",
          grantable: false,
        },
      ],
      relations: [relation("public", "owned", { extension: "e" })],
      routines: [routine("public", "ownedfn", "K:null", { extension: "e" })],
      default_privileges: [
        {
          role: "r",
          schema: "public",
          object_type: "table",
          grantee: "anon",
          privilege: "SELECT",
          grantable: false,
        },
        {
          role: "r",
          schema: null,
          object_type: "function",
          grantee: "anon",
          privilege: "EXECUTE",
          grantable: false,
        },
        {
          role: "r",
          schema: "auth",
          object_type: "table",
          grantee: "anon",
          privilege: "SELECT",
          grantable: false,
        },
      ],
      roles: [
        {
          name: "authenticated",
          superuser: false,
          bypass_rls: false,
          can_login: false,
          member_of: [],
          settings: [{ name: "pgrst.x", database: null, value: toks("R:1-7") }],
        },
        {
          name: "plain",
          superuser: false,
          bypass_rls: false,
          can_login: false,
          member_of: [],
          settings: [],
        },
      ],
      extensions: [
        { name: "pgcrypto", version: "1", schema: "ext" },
        { name: "plpgsql", version: "1", schema: "pg_catalog" },
      ],
      publications: [
        {
          name: "pub",
          owner: "o",
          all_tables: false,
          tables: [
            { schema: "public", table: "t" },
            { schema: "auth", table: "u" },
          ],
          schemas: [],
        },
      ],
      schemas: [{ name: "public", owner: "o", extension: null }],
    });
    const grants = base.subjects.filter((s) => s.subject.kind === "grant");
    expect(grants.map((g) => g.subject.parent)).toEqual([
      "database:anon:CONNECT",
      "schema:anon:USAGE",
      "function:anon:EXECUTE",
      "table:anon:SELECT",
      "column:anon:SELECT",
    ]);
    const schemaGrant = grants.find((g) => g.subject.parent === "schema:anon:USAGE");
    expect(pairs(schemaGrant?.facts ?? [])).toEqual([
      "in-schema public catalog-dependency certain static",
      "names-role anon catalog-dependency certain static",
      "privilege anon:USAGE catalog-dependency certain static",
    ]);
    expect(
      pairs(grants.find((g) => g.subject.kind === "grant" && g.subject.name === "db")?.facts ?? []),
    ).toEqual([
      "names-role anon catalog-dependency certain static",
      "privilege anon:CONNECT catalog-dependency certain static",
    ]);
    expect(grants.find((g) => g.subject.signature === "a integer")).toBeDefined();
    const defaults = base.subjects.filter((s) => s.subject.kind === "default-privilege");
    expect(defaults.map((d) => [d.subject.schema, d.subject.name, d.subject.parent])).toEqual([
      [null, "function", "r:anon:EXECUTE"],
      ["public", "table", "r:anon:SELECT"],
    ]);
    expect(pairs(defaults[0]?.facts ?? [])).toEqual([
      "names-role anon catalog-dependency certain static",
    ]);
    const setting = find(base.subjects, "role-setting", "authenticated");
    expect(setting.subject).toMatchObject({ schema: null, parent: "pgrst.x" });
    expect(pairs(setting.facts)).toEqual([
      "names-role authenticated catalog-dependency certain static",
      "role-setting pgrst.x catalog-dependency certain static",
    ]);
    // Every extension is a subject, also one in a managed schema or in pg_catalog.
    expect(pairs(find(base.subjects, "extension", "pgcrypto").facts)).toEqual([
      "extension pgcrypto catalog-dependency certain static",
      "in-schema ext catalog-dependency certain static",
    ]);
    expect(find(base.subjects, "extension", "plpgsql").subject.schema).toBe("pg_catalog");
    const members = base.subjects.filter((s) => s.subject.kind === "publication-table");
    expect(members).toHaveLength(1);
    expect(pairs(members[0]?.facts ?? [])).toEqual([
      "publication-member pub catalog-dependency certain static",
      "references-relation public.t catalog-dependency certain static",
    ]);
    expect(members[0]?.subject).toMatchObject({ name: "t", parent: "pub" });
    expect(pairs(base.database)).toEqual([
      "extension pgcrypto catalog-dependency certain static",
      "extension plpgsql catalog-dependency certain static",
      "in-schema public catalog-dependency certain static",
      "names-role authenticated catalog-dependency certain static",
      "names-role plain catalog-dependency certain static",
      "publication-member pub catalog-dependency certain static",
      "role-setting pgrst.x catalog-dependency certain static",
    ]);
  });
});

describe("skip rules", () => {
  test("extension-owned, managed-schema and system objects are skipped", () => {
    const base = run({
      relations: [
        relation("public", "owned", {
          extension: "e",
          columns: [{ name: "c", type: "text", default: toks("f ( )"), generated: null }],
        }),
        relation("auth", "users", {
          columns: [{ name: "c", type: "text", default: toks("f ( )"), generated: null }],
        }),
        relation("pg_catalog", "pg_class"),
        relation("information_schema", "tables"),
        relation("public", "mine"),
      ],
      routines: [
        routine("public", "owned_fn", "K:null", { extension: "e" }),
        routine("auth", "uid", "K:null"),
        routine("pg_catalog", "now", "K:null"),
        routine("public", "mine_fn", "K:null"),
      ],
      constraints: [
        {
          schema: "public",
          table: "owned",
          name: "c1",
          kind: "check",
          definition: toks("a"),
          references: null,
        },
        {
          schema: "auth",
          table: "users",
          name: "c2",
          kind: "check",
          definition: toks("a"),
          references: null,
        },
        {
          schema: "public",
          table: "mine",
          name: "c3",
          kind: "check",
          definition: toks("a"),
          references: null,
        },
      ],
      policies: [
        policy("auth", "users", "on_managed", null),
        policy("pg_catalog", "pg_class", "on_system", null),
      ],
      triggers: [
        {
          schema: "auth",
          table: "users",
          name: "t_managed",
          routine: { schema: "public", name: "h", signature: "" },
          definition: toks("K:create"),
          enabled: true,
        },
        {
          schema: "information_schema",
          table: "x",
          name: "t_system",
          routine: { schema: "public", name: "h", signature: "" },
          definition: toks("K:create"),
          enabled: true,
        },
      ],
      extensions: [{ name: "e", version: "1", schema: "auth" }],
    });
    expect(base.subjects.map((s) => `${s.subject.kind} ${s.subject.name}`)).toEqual([
      "constraint c3",
      "extension e",
      "function mine_fn",
      "policy on_managed",
      "table mine",
      "trigger t_managed",
    ]);
  });
});

describe("dependencies", () => {
  const dep = (
    from: Partial<CatalogSnapshot["dependencies"][number]["from"]>,
    to: Partial<CatalogSnapshot["dependencies"][number]["to"]>,
  ): CatalogSnapshot["dependencies"][number] => ({
    from: {
      kind: "function",
      schema: "public",
      name: "f",
      signature: "a uuid",
      parent: null,
      ...from,
    },
    to: { kind: "function", schema: "auth", name: "uid", signature: "", parent: null, ...to },
  });

  test("each dependent kind receives the referenced objects, certain from the catalog", () => {
    const base = run({
      relations: [
        relation("public", "t", {
          columns: [{ name: "c", type: "text", default: toks("K:null"), generated: null }],
        }),
        relation("public", "v", { kind: "view" }),
        relation("public", "mv", { kind: "materialized-view" }),
      ],
      policies: [policy("public", "t", "p", null)],
      constraints: [
        {
          schema: "public",
          table: "t",
          name: "k",
          kind: "check",
          definition: toks("a"),
          references: null,
        },
      ],
      triggers: [
        {
          schema: "public",
          table: "t",
          name: "tr",
          routine: { schema: "public", name: "h", signature: "" },
          definition: toks("K:create"),
          enabled: true,
        },
      ],
      routines: [
        routine("public", "f", null, { signature: "a uuid, b text" }),
        routine("public", "f", null, { signature: "x" }),
      ],
      dependencies: [
        dep({ kind: "policy", signature: null, name: "p", parent: "public.t" }, {}),
        dep(
          { kind: "column-default", signature: null, name: "c", parent: "public.t" },
          { kind: "table", schema: "public", name: "other", signature: null },
        ),
        dep(
          { kind: "constraint", signature: null, name: "k", parent: "public.t" },
          { kind: "type", schema: "public", name: "ty", signature: null },
        ),
        dep(
          { kind: "view", signature: null, name: "v" },
          { kind: "view", schema: "public", name: "w", signature: null },
        ),
        dep(
          { kind: "materialized-view", signature: null, name: "mv" },
          { kind: "materialized-view", schema: "public", name: "m2", signature: null },
        ),
        dep(
          { kind: "trigger", signature: null, name: "tr", parent: "public.t" },
          { kind: "function", schema: "public", name: "h", signature: "" },
        ),
        dep({}, { kind: "table", schema: "public", name: "t", signature: null }),
        dep({}, {}),
        // Ignored: a column target, a table dependent, an unknown dependent, a schemaless target.
        dep(
          {},
          { kind: "column", schema: "public", name: "c", signature: null, parent: "public.t" },
        ),
        dep({ kind: "table", signature: null, name: "t" }, {}),
        dep({ kind: "policy", signature: null, name: "gone", parent: "public.t" }, {}),
        dep({}, { kind: "role", schema: null, name: "r", signature: null }),
        dep({}, { kind: "function", schema: null, name: "n", signature: "" }),
      ],
    });
    const got = (kind: string, name: string): string[] =>
      pairs(find(base.subjects, kind, name).facts).filter(
        (p) => p.includes("catalog-dependency certain static") && !p.startsWith("in-"),
      );
    expect(got("policy", "p")).toContain(
      "calls-routine auth.uid catalog-dependency certain static",
    );
    expect(got("column-default", "c")).toContain(
      "references-relation public.other catalog-dependency certain static",
    );
    expect(got("constraint", "k")).toContain(
      "references-type public.ty catalog-dependency certain static",
    );
    expect(got("view", "v")).toContain(
      "references-relation public.w catalog-dependency certain static",
    );
    expect(got("materialized-view", "mv")).toContain(
      "references-relation public.m2 catalog-dependency certain static",
    );
    expect(got("trigger", "tr")).toContain(
      "calls-routine public.h catalog-dependency certain static",
    );
    const overloads = base.subjects.filter((s) => s.subject.kind === "function");
    expect(overloads).toHaveLength(2);
    for (const o of overloads) {
      expect(pairs(o.facts)).toContain(
        "references-relation public.t catalog-dependency certain static",
      );
      expect(pairs(o.facts)).toContain("calls-routine auth.uid catalog-dependency certain static");
    }
    expect(callsOf(base, "table", "t")).toEqual([]);
  });

  test("a fact from two sources is kept once per source and calls follow facts", () => {
    const base = run({
      policies: [policy("public", "t", "p", "auth . uid ( )")],
      dependencies: [dep({ kind: "policy", signature: null, name: "p", parent: "public.t" }, {})],
    });
    const calls = find(base.subjects, "policy", "p").facts.filter(
      (f) => f.kind === "calls-routine",
    );
    expect(calls.map((f) => f.source)).toEqual(["catalog-dependency", "token-stream"]);
    expect(base.calls.map((c) => [c.callee, c.confidence, c.target])).toEqual([
      ["auth.uid", "certain", "static"],
      ["auth.uid", "certain", "static"],
    ]);
  });
});

function callsOf(base: ReturnType<typeof run>, kind: string, name: string): Fact[] {
  return find(base.subjects, kind, name).facts.filter((f) => f.kind === "calls-routine");
}

describe("order", () => {
  test("subjects are sorted by kind, schema, name, signature and parent", () => {
    const base = run({
      routines: [
        routine("public", "b", null, { signature: "y" }),
        routine("public", "b", null, { signature: "x" }),
        routine("public", "a", null),
      ],
      policies: [policy("public", "t2", "p", null), policy("public", "t1", "p", null)],
      roles: [
        {
          name: "r",
          superuser: false,
          bypass_rls: false,
          can_login: false,
          member_of: [],
          settings: [{ name: "s", database: null, value: toks("R:1-7") }],
        },
      ],
    });
    expect(
      base.subjects.map((s) => [
        s.subject.kind,
        s.subject.name,
        s.subject.signature,
        s.subject.parent,
      ]),
    ).toEqual([
      ["function", "a", "", null],
      ["function", "b", "x", null],
      ["function", "b", "y", null],
      ["policy", "p", null, "public.t1"],
      ["policy", "p", null, "public.t2"],
      ["role-setting", "r", null, "s"],
    ]);
  });
});

describe("identity and privileges", () => {
  describe("a subject has one identity", () => {
    const grant = (grantor: string): CatalogSnapshot["grants"][number] => ({
      on: "function",
      schema: "public",
      name: "f",
      signature: "a integer",
      grantor,
      grantee: "anon",
      privilege: "EXECUTE",
      grantable: false,
    });
    const setting = (database: string | null) => ({
      name: "s",
      database,
      value: toks("R:1-7"),
    });

    test("grants from two grantors and a setting in two scopes each make one subject", () => {
      const base = run({
        grants: [grant("g1"), grant("g2")],
        roles: [
          {
            name: "r",
            superuser: false,
            bypass_rls: false,
            can_login: false,
            member_of: [],
            settings: [setting(null), setting("postgres")],
          },
        ],
      });
      expect(base.subjects.filter((s) => s.subject.kind === "grant")).toHaveLength(1);
      expect(base.subjects.filter((s) => s.subject.kind === "role-setting")).toHaveLength(1);
      const keys = base.subjects.map((s) => JSON.stringify(s.subject));
      expect(new Set(keys).size).toBe(keys.length);
    });
  });

  describe("privileges and ownership", () => {
    const held = (
      on: "relation" | "schema",
      schema: string,
      name: string,
      granted: string[],
    ): CatalogSnapshot["privileges"][number] => ({
      role: "anon",
      on,
      schema,
      name,
      signature: null,
      granted,
    });

    test("a relation or function privilege counts only with USAGE on its schema", () => {
      const patch = {
        relations: [relation("app_private", "t"), relation("public", "u")],
        routines: [routine("app_private", "f", null)],
      };
      const without = run({
        ...patch,
        privileges: [
          held("relation", "app_private", "t", ["SELECT"]),
          held("relation", "public", "u", ["SELECT"]),
          held("schema", "public", "public", ["USAGE"]),
          {
            role: "anon",
            on: "function",
            schema: "app_private",
            name: "f",
            signature: "",
            granted: ["EXECUTE"],
          },
        ],
      });
      const values = (name: string) =>
        pairs(find(without.subjects, "table", name).facts).filter((f) => f.startsWith("privilege"));
      expect(values("t")).toEqual([]);
      expect(values("u")).toEqual(["privilege anon:SELECT catalog-dependency certain static"]);
      expect(
        pairs(find(without.subjects, "function", "f").facts).filter((f) =>
          f.startsWith("privilege"),
        ),
      ).toEqual([]);
    });

    test("a schema without USAGE for the role gives no privilege, with USAGE it does", () => {
      const rows = [held("relation", "s", "t", ["SELECT"])];
      const facts = (extra: CatalogSnapshot["privileges"]) =>
        pairs(
          find(
            run({ relations: [relation("s", "t")], privileges: [...rows, ...extra] }).subjects,
            "table",
            "t",
          ).facts,
        ).filter((f) => f.startsWith("privilege"));
      expect(facts([])).toEqual([]);
      expect(facts([{ ...held("schema", "s", "s", ["USAGE"]), role: "other" }])).toEqual([]);
      expect(facts([held("schema", "s", "s", ["USAGE"])])).toHaveLength(1);
    });

    test("a grant to the owner of the object is skipped, a grant to another role is kept", () => {
      const grant = (
        on: CatalogSnapshot["grants"][number]["on"],
        name: string,
        grantee: string,
        extra: Partial<CatalogSnapshot["grants"][number]> = {},
      ): CatalogSnapshot["grants"][number] => ({
        on,
        schema: on === "schema" ? null : "public",
        name,
        signature: null,
        grantor: "g",
        grantee,
        privilege: "SELECT",
        grantable: false,
        ...extra,
      });
      const base = run({
        relations: [relation("public", "t", { owner: "owner_t" })],
        routines: [routine("public", "f", null, { owner: "owner_f", signature: "a integer" })],
        schemas: [{ name: "public", owner: "owner_s", extension: null }],
        grants: [
          grant("table", "t", "owner_t"),
          grant("table", "t", "anon"),
          grant("column", "t.c", "owner_t"),
          grant("function", "f", "owner_f", { signature: "a integer" }),
          grant("function", "f", "anon", { signature: "a integer" }),
          grant("schema", "public", "owner_s"),
          grant("schema", "public", "anon"),
        ],
      });
      expect(
        base.subjects
          .filter((s) => s.subject.kind === "grant")
          .map((s) => s.subject.parent)
          .sort(),
      ).toEqual(["function:anon:SELECT", "schema:anon:SELECT", "table:anon:SELECT"]);
    });
  });
});

describe("configuration relations", () => {
  // The call the collector makes for a cron job command.
  const doBlock = new Redactor({ exact: [], prefix: [] }).expression(
    "do $$begin perform net.http_post(); end$$",
  );
  test("the do-block command is redacted, not null", () => {
    expect(doBlock).not.toBeNull();
  });
  const base = run({
    extensions: [{ name: "pgsodium", version: "1", schema: "ext" }],
    cron_jobs: [
      {
        name: "j",
        schedule: "* * * * *",
        active: true,
        command: toks("select a . f ( N:1 ) , b . g ( N:2 )"),
        over_cap: false,
      },
      {
        name: "do_block",
        schedule: "* * * * *",
        active: true,
        command: doBlock,
        over_cap: false,
      },
    ],
    vault_secrets: [{ name: "s" }],
    queues: [{ name: "q", unlogged: false, partitioned: false }],
    buckets: [
      { id: "b1", name: "named", public: true },
      { id: "b2", name: "", public: false },
    ],
    foreign_servers: [
      { name: "withHandler", wrapper: "w", handler_extension: "x" },
      { name: "bare", wrapper: "w", handler_extension: null },
    ],
    user_mappings: [{ server: "srv", role: "anon" }],
    security_labels: [
      { provider: "pgsodium", object_type: "column", schema: "private", name: "private.t.c" },
      { provider: "absent", object_type: "table", schema: null, name: "t" },
      { provider: "absent", object_type: "column", schema: "Odd S", name: '"Odd S".t.d' },
    ],
  });
  const of = (kind: string, name: string) => find(base.subjects, kind, name);

  test("a cron job calls each routine of its command, probably", () => {
    expect(pairs(of("cron-job", "j").facts)).toEqual([
      "calls-routine a.f token-stream probable static",
      "calls-routine b.g token-stream probable static",
    ]);
  });

  test("a dollar-quoted DO block hides its calls: an intended limit of the redactor", () => {
    const job = of("cron-job", "do_block");
    expect(job.subject.name).toBe("do_block");
    expect(pairs(job.facts).filter((fact) => fact.startsWith("calls-routine"))).toEqual([]);
  });

  test("vault secrets, queues and buckets carry no facts; a bucket falls back to its id", () => {
    expect(of("vault-secret", "s").facts).toEqual([]);
    expect(of("queue", "q").facts).toEqual([]);
    expect(of("bucket", "named").facts).toEqual([]);
    expect(of("bucket", "b2").facts).toEqual([]);
  });

  test("a foreign server names its handler's extension when there is one", () => {
    expect(pairs(of("foreign-server", "withHandler").facts)).toEqual([
      "extension x catalog-dependency certain static",
    ]);
    expect(of("foreign-server", "bare").facts).toEqual([]);
  });

  test("a user mapping is the server with the role as its parent", () => {
    const mapping = of("user-mapping", "srv");
    expect(mapping.subject.parent).toBe("anon");
    expect(pairs(mapping.facts)).toEqual(["names-role anon catalog-dependency certain static"]);
  });

  test("a security label names its provider only when that extension is installed", () => {
    expect(pairs(of("security-label", "t.c").facts)).toEqual([
      "extension pgsodium catalog-dependency certain static",
      "in-schema private catalog-dependency certain static",
    ]);
    expect(of("security-label", "t").facts).toEqual([]);
  });

  test("a schema that needs quoting is stripped from the label name in its quoted form", () => {
    expect(of("security-label", "t.d").subject.schema).toBe("Odd S");
  });

  test("no security label subject repeats its schema in its display", () => {
    for (const { subject } of base.subjects.filter((s) => s.subject.kind === "security-label")) {
      expect(subjectDisplay(subject)).not.toMatch(/^([^.]+)\.\1\./);
    }
    expect(subjectDisplay(of("security-label", "t.c").subject)).toBe("private.t.c");
  });
});
