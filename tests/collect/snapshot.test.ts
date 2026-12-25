import { describe, expect, test } from "vitest";
import { Redactor } from "../../src/collect/redact.ts";
import {
  buildSnapshot,
  compareSnapshots,
  shedToLimit,
  type RowsByQuery,
} from "../../src/collect/snapshot.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import type { CoverageEntry } from "../../src/model/snapshot.ts";
import { routine } from "../engine/build.ts";

const complete = (query: string, rows = 0): CoverageEntry => ({
  query,
  status: "complete",
  rows,
  detail: null,
});

function build(
  rows: RowsByQuery,
  coverage: CoverageEntry[] = [],
  redactor = new Redactor({ exact: [], prefix: [] }),
) {
  return buildSnapshot(rows, {
    toolVersion: "9.9.9",
    label: null,
    serverVersionNum: 170012,
    createdAt: "2026-12-02T00:00:00.000Z",
    tls: "none",
    platformHost: false,
    connectingRole: {
      superuser: false,
      bypass_rls: false,
      owns_user_tables: false,
      can_write: false,
    },
    coverage,
    redactor,
  });
}

const relation = (
  schema: string,
  name: string,
  {
    parent = null,
    ...extra
  }: { parent?: readonly [string, string] | null } & Record<string, unknown> = {},
) => ({
  page_key: "1",
  schema_name: schema,
  name,
  kind: "r",
  owner: "owner",
  rls_enabled: false,
  rls_forced: false,
  replica_identity: "d",
  is_partition: false,
  parent_schema_name: parent?.[0] ?? null,
  parent_name: parent?.[1] ?? null,
  extension: null,
  ...extra,
});

describe("the canonical snapshot", () => {
  test("the newest platform migrations are kept when plain, and read as none otherwise", () => {
    const kept = build({
      "auth-migration": [{ version: "20261030120000" }],
      "storage-migration": [{ name: "s3-multipart-uploads-parts-index" }],
    });
    expect(kept.platform_migrations).toEqual({
      auth: "20261030120000",
      storage: "s3-multipart-uploads-parts-index",
    });
    const hostile = build({
      "auth-migration": [{ version: "a b\u001b[31m" }],
      "storage-migration": [{ name: "x".repeat(129) }],
    });
    expect(hostile.platform_migrations).toEqual({ auth: null, storage: null });
    expect(build({}).platform_migrations).toEqual({ auth: null, storage: null });
    // A name that passed the field cap arrives as null with over_cap set: it is dropped and counted.
    const over = build(
      {
        "auth-migration": [{ version: null, over_cap: true }],
        "storage-migration": [{ name: null, over_cap: true }],
      },
      [complete("auth-migration", 1), complete("storage-migration", 1)],
    );
    expect(over.platform_migrations).toEqual({ auth: null, storage: null });
    expect(over.coverage.map((c) => [c.query, c.status])).toEqual([
      ["auth-migration", "limit-exceeded"],
      ["storage-migration", "limit-exceeded"],
    ]);
    expect(kept.header.platform_host).toBe(false);
  });

  test("header, letters mapped to enumerations, no object identifiers", () => {
    const snapshot = build(
      {
        relations: [
          relation("s", "t", { kind: "p", rls_enabled: true, replica_identity: "f" }),
          relation("s", "v", { kind: "v", replica_identity: "n" }),
          relation("s", "m", { kind: "m" }),
          relation("s", "f", { kind: "f" }),
          relation("s", "q", { kind: "S" }),
          relation("s", "bad", { kind: "?" }),
        ],
        "view-definitions": [
          { page_key: "2", schema_name: "s", name: "v", definition: "SELECT 1 AS a" },
        ],
        constraints: [
          {
            page_key: "3",
            schema_name: "s",
            table_name: "t",
            name: "c1",
            kind: "c",
            definition: "CHECK (a > 0)",
            ref_schema_name: null,
            ref_table_name: null,
          },
          {
            page_key: "4",
            schema_name: "s",
            table_name: "t",
            name: "c2",
            kind: "f",
            definition: "FOREIGN KEY (a) REFERENCES s.v(a)",
            ref_schema_name: "s",
            ref_table_name: "v",
          },
          ...["p", "u", "x", "n", "t"].map((kind) => ({
            page_key: "5",
            schema_name: "s",
            table_name: "t",
            name: `k${kind}`,
            kind,
            definition: "X",
            ref_schema_name: null,
            ref_table_name: null,
          })),
          {
            page_key: "6",
            schema_name: "s",
            table_name: "t",
            name: "bad",
            kind: "?",
            definition: "X",
            ref_schema_name: null,
            ref_table_name: null,
          },
        ],
        policies: ["*", "r", "a", "w", "d", "?"].map((command, index) => ({
          page_key: "7",
          schema_name: "s",
          table_name: "t",
          name: `p${String(index)}`,
          command,
          permissive: index % 2 === 0,
          roles: ["z", "a", "public"],
          using_expression: "true",
          check_expression: null,
        })),
        routines: ["f", "p", "a", "w", "?"].map((kind) => ({
          page_key: "8",
          schema_name: "s",
          name: `r${kind}`,
          arguments: "a integer",
          kind,
          language: "sql",
          security_definer: true,
          owner: "o",
          settings: ["search_path=pg_catalog, public", "x=secret"],
          result: "integer",
          body: "select 1",
          sql_body: null,
          extension: null,
        })),
        "event-triggers": [
          {
            name: "e",
            event: "ddl_command_end",
            function_schema_name: "s",
            function_name: "fn",
            function_arguments: "",
            enabled: "D",
          },
        ],
        triggers: [
          {
            page_key: "9",
            schema_name: "s",
            table_name: "t",
            name: "tr",
            function_schema_name: "s",
            function_name: "fn",
            function_arguments: "",
            definition: "CREATE TRIGGER tr",
            enabled: "O",
          },
          {
            page_key: "9",
            schema_name: "s",
            table_name: "t",
            name: "tr2",
            function_schema_name: "s",
            function_name: "fn",
            function_arguments: "",
            definition: "CREATE TRIGGER tr2",
            enabled: "D",
          },
        ],
        "default-privileges": ["r", "S", "f", "T", "n", "?"].map((object_type) => ({
          page_key: "10",
          role_name: "r",
          schema_name: null,
          object_type,
          grantee: "g",
          privilege: "SELECT",
          grantable: false,
        })),
      },
      [complete("relations")],
    );

    expect(snapshot).toMatchObject({
      schema_version: 1,
      header: {
        tool_version: "9.9.9",
        server_version_num: 170012,
        created_at: "2026-12-02T00:00:00.000Z",
        label: null,
        confidential: true,
      },
    });
    expect(snapshot.relations.map((r) => [r.name, r.kind, r.replica_identity])).toEqual([
      ["f", "foreign-table", "default"],
      ["m", "materialized-view", "default"],
      ["q", "sequence", "default"],
      ["t", "partitioned-table", "full"],
      ["v", "view", "nothing"],
    ]);
    expect(snapshot.relations.find((r) => r.name === "v")?.definition?.tokens[0]?.v).toBe("select");
    expect(snapshot.relations.find((r) => r.name === "t")?.definition).toBeNull();
    expect(snapshot.constraints.map((c) => c.kind).sort()).toEqual(
      ["check", "foreign-key", "primary-key", "trigger", "unique", "exclusion", "not-null"].sort(),
    );
    expect(snapshot.constraints.find((c) => c.name === "c2")?.references).toEqual({
      schema: "s",
      table: "v",
    });
    expect(snapshot.policies.map((p) => p.command)).toEqual([
      "all",
      "select",
      "insert",
      "update",
      "delete",
    ]);
    expect(snapshot.policies[0]?.roles).toEqual(["a", "public", "z"]);
    expect(snapshot.routines.map((r) => r.kind)).toEqual([
      "aggregate",
      "function",
      "procedure",
      "window",
    ]);
    expect(snapshot.routines[0]?.search_path).toEqual(["pg_catalog", "public"]);
    // The section's own key is the one place the word appears.
    expect(JSON.stringify(snapshot).replace('"vault_secrets"', '"vault"')).not.toContain("secret");
    expect(snapshot.event_triggers[0]?.enabled).toBe(false);
    expect(snapshot.triggers.map((t) => [t.name, t.enabled])).toEqual([
      ["tr", true],
      ["tr2", false],
    ]);
    expect(snapshot.default_privileges.map((d) => d.object_type)).toEqual(
      ["function", "table", "schema", "sequence", "type"].sort(),
    );
    expect(JSON.stringify(snapshot)).not.toContain("page_key");
  });

  test("every array is sorted by code unit, whatever the order of the rows", () => {
    const rows = (order: number[]): RowsByQuery => ({
      schemas: order.map((i) => ({
        page_key: String(i),
        name: ["b", "B", "a", "é"][i],
        owner: "o",
        extension: null,
      })),
      extensions: order.map((i) => ({
        name: ["b", "B", "a", "é"][i],
        version: "1",
        schema_name: "s",
      })),
    });
    const forward = build(rows([0, 1, 2, 3]), [complete("zz"), complete("aa")]);
    const backward = build(rows([3, 2, 1, 0]), [complete("aa"), complete("zz")]);
    expect(forward.schemas.map((s) => s.name)).toEqual(["B", "a", "b", "é"]);
    expect(forward.coverage.map((c) => c.query)).toEqual(["aa", "zz"]);
    expect(canonicalJson(forward)).toBe(canonicalJson(backward));
  });

  test("partitions roll up to the root: omitted, counted, and their members attributed to it", () => {
    const snapshot = build({
      relations: [
        relation("s", "root", { kind: "p" }),
        relation("s", "mid", { kind: "p", is_partition: true, parent: ["s", "root"] }),
        relation("s", "leaf", { is_partition: true, parent: ["s", "mid"] }),
        relation("s", "other", { is_partition: true, parent: ["s", "gone"] }),
      ],
      columns: [
        ...["root", "mid", "leaf"].flatMap((table) => [
          {
            page_key: "1",
            schema_name: "s",
            table_name: table,
            column_name: "id",
            attnum: 1,
            type: "bigint",
            generated: "",
            expression: null,
          },
          {
            page_key: "1",
            schema_name: "s",
            table_name: table,
            column_name: "total",
            attnum: 2,
            type: "integer",
            generated: "s",
            expression: "(id * 2)",
          },
        ]),
        {
          page_key: "1",
          schema_name: "s",
          table_name: "leaf",
          column_name: "extra",
          attnum: 3,
          type: "text",
          generated: "",
          expression: "'x'::text",
        },
      ],
      constraints: [
        {
          page_key: "1",
          schema_name: "s",
          table_name: "root",
          name: "root_pkey",
          kind: "p",
          definition: "PRIMARY KEY (id)",
          ref_schema_name: null,
          ref_table_name: null,
        },
        {
          page_key: "2",
          schema_name: "s",
          table_name: "leaf",
          name: "leaf_pkey",
          kind: "p",
          definition: "PRIMARY KEY (id)",
          ref_schema_name: null,
          ref_table_name: null,
        },
        {
          page_key: "3",
          schema_name: "s",
          table_name: "leaf",
          name: "leaf_check",
          kind: "c",
          definition: "CHECK (id > 0)",
          ref_schema_name: null,
          ref_table_name: null,
        },
        {
          page_key: "4",
          schema_name: "s",
          table_name: "mid",
          name: "leaf_check",
          kind: "c",
          definition: "CHECK (id > 0)",
          ref_schema_name: null,
          ref_table_name: null,
        },
      ],
      policies: [
        {
          page_key: "1",
          schema_name: "s",
          table_name: "root",
          name: "p",
          command: "r",
          permissive: true,
          roles: [],
          using_expression: "true",
          check_expression: null,
        },
        {
          page_key: "2",
          schema_name: "s",
          table_name: "leaf",
          name: "p",
          command: "r",
          permissive: true,
          roles: [],
          using_expression: "true",
          check_expression: null,
        },
      ],
      triggers: [
        {
          page_key: "1",
          schema_name: "s",
          table_name: "root",
          name: "t",
          function_schema_name: "s",
          function_name: "f",
          function_arguments: "",
          definition: "CREATE TRIGGER t ON s.root",
          enabled: "O",
        },
        {
          page_key: "2",
          schema_name: "s",
          table_name: "leaf",
          name: "t",
          function_schema_name: "s",
          function_name: "f",
          function_arguments: "",
          definition: "CREATE TRIGGER t ON s.leaf",
          enabled: "O",
        },
      ],
      "table-grants": [
        {
          page_key: "1",
          on_kind: "table",
          schema_name: "s",
          name: "root",
          grantor: "o",
          grantee: "g",
          privilege: "SELECT",
          grantable: false,
        },
        {
          page_key: "2",
          on_kind: "table",
          schema_name: "s",
          name: "leaf",
          grantor: "o",
          grantee: "g",
          privilege: "SELECT",
          grantable: false,
        },
      ],
      "column-grants": [
        {
          page_key: "2",
          schema_name: "s",
          table_name: "leaf",
          column_name: "id",
          grantor: "o",
          grantee: "g",
          privilege: "UPDATE",
          grantable: false,
        },
      ],
      "publication-tables": [
        { page_key: "1", publication_name: "pub", schema_name: "s", table_name: "root" },
        { page_key: "1", publication_name: "pub", schema_name: "s", table_name: "leaf" },
      ],
      publications: [{ page_key: "1", name: "pub", owner: "o", all_tables: false }],
      dependencies: [
        {
          page_key: "1",
          from_type: "policy",
          from_identity: "p on s.leaf",
          to_type: "function",
          to_identity: "s.f()",
        },
        {
          page_key: "1",
          from_type: "policy",
          from_identity: "p on s.root",
          to_type: "function",
          to_identity: "s.f()",
        },
      ],
    });
    expect(snapshot.relations.map((r) => [r.name, r.partitions])).toEqual([
      ["other", 0],
      ["root", 2],
    ]);
    const root = snapshot.relations.find((r) => r.name === "root");
    expect(root?.columns.map((c) => c.name)).toEqual(["extra", "id", "total"]);
    expect(root?.columns.find((c) => c.name === "total")).toMatchObject({
      default: null,
      generated: { tokens: expect.any(Array) as unknown },
    });
    expect(root?.columns.find((c) => c.name === "extra")?.default?.tokens[0]?.t).toBe(
      "redacted-string",
    );
    expect(snapshot.constraints.map((c) => `${c.table}.${c.name}`)).toEqual([
      "root.leaf_check",
      "root.root_pkey",
    ]);
    expect(snapshot.policies).toHaveLength(1);
    expect(snapshot.triggers).toHaveLength(1);
    expect(snapshot.grants.map((g) => [g.on, g.name, g.privilege])).toEqual([
      ["column", "root.id", "UPDATE"],
      ["table", "root", "SELECT"],
    ]);
    expect(snapshot.publications[0]?.tables).toEqual([{ schema: "s", table: "root" }]);
    expect(snapshot.dependencies).toHaveLength(1);
    expect(snapshot.dependencies[0]?.from).toMatchObject({ kind: "policy", parent: "s.root" });
  });

  test("roles with memberships and settings; a setting for every role is a database setting", () => {
    const snapshot = build(
      {
        roles: [
          { page_key: "1", name: "b", superuser: false, bypass_rls: false, can_login: true },
          { page_key: "2", name: "a", superuser: true, bypass_rls: true, can_login: false },
        ],
        "role-memberships": [
          { page_key: "1", member_name: "b", role_name: "z" },
          { page_key: "1", member_name: "b", role_name: "a" },
        ],
        "role-settings": [
          { page_key: "1", role_name: null, database_name: "d", settings: ["app.x=1"] },
          {
            page_key: "2",
            role_name: "b",
            database_name: null,
            settings: ["pgrst.k=SECRETVALUE", "statement_timeout=3s"],
          },
        ],
      },
      [],
      new Redactor({ exact: ["3s"], prefix: [] }),
    );
    expect(snapshot.roles.map((r) => r.name)).toEqual(["a", "b"]);
    const b = snapshot.roles[1];
    expect(b?.member_of).toEqual(["a", "z"]);
    expect(b?.settings.map((s) => [s.name, s.value.tokens[0]?.t])).toEqual([
      ["pgrst.k", "redacted-string"],
      ["statement_timeout", "kept-string"],
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("SECRETVALUE");
    expect(snapshot.database_settings).toEqual([
      { name: "app.x", database: "d", value: { tokens: [{ t: "redacted-string", v: "1-7" }] } },
    ]);
    expect(snapshot.redaction.strings).toBe(2);
  });

  test("routines: language, sql bodies, extension tags", () => {
    const base = {
      page_key: "1",
      schema_name: "s",
      arguments: "",
      kind: "f",
      security_definer: false,
      owner: "o",
      settings: null,
      result: null,
      sql_body: null,
      extension: null,
    };
    const snapshot = build({
      routines: [
        { ...base, name: "js", language: "plv8", body: "return 'sb_secret';" },
        { ...base, name: "native", language: "c", body: null, extension: "ext" },
        {
          ...base,
          name: "atomic",
          language: "sql",
          body: "",
          sql_body: "BEGIN ATOMIC SELECT 1; END",
        },
      ],
      schemas: [{ page_key: "1", name: "s", owner: "o", extension: "ext" }],
    });
    expect(
      snapshot.routines.map((r) => [r.name, r.body === null, r.extension, r.result_type]),
    ).toEqual([
      ["atomic", false, null, ""],
      ["js", true, null, ""],
      ["native", true, "ext", ""],
    ]);
    expect(snapshot.schemas[0]?.extension).toBe("ext");
    expect(snapshot.redaction.strings).toBe(1);
  });

  test("dependencies map identities to references and drop what cannot be mapped", () => {
    const row = (
      from_type: string,
      from_identity: string,
      to_type: string,
      to_identity: string,
    ) => ({ page_key: "1", from_type, from_identity, to_type, to_identity });
    const snapshot = build({
      relations: [
        relation("s", "v", { kind: "v" }),
        relation("s", "mv", { kind: "m" }),
        relation("s", "t"),
      ],
      dependencies: [
        row("policy", 'pol on s."My T"', "function", "s.fn(integer, text)"),
        row("default value", "for s.t.id", "function", "s.gen()"),
        row("default value", "for s.t.id", "table column", "s.t.id"),
        row("table constraint", "c on s.t", "table column", "s.t.id"),
        row("table constraint", "fk on s.t", "table column", "s.other.id"),
        row("rule", '"_RETURN" on s.v', "table", "s.t"),
        row("rule", '"_RETURN" on s.mv', "view", "s.v"),
        row("trigger", "tr on s.t", "function", "s.trig()"),
        row("function", "s.f()", "materialized view", "s.mv"),
        row("function", "s.f()", "type", "s.my_type"),
        row("function", "s.f()", "sequence", "s.seq"),
        row("function", "s.f()", "table column", "s.t.c"),
        row("function", "garbage", "table", "s.t"),
        row("unknown", "x", "table", "s.t"),
        row("rule", '"_RETURN" on s.v', "table column", "s.v.a"),
      ],
    });
    const brief = snapshot.dependencies.map(
      (d) =>
        `${d.from.kind}:${d.from.name}${d.from.signature ?? ""} -> ${d.to.kind}:${d.to.name}${d.to.signature ?? ""}`,
    );
    expect(brief).toEqual(
      [
        "column-default:id -> function:gen",
        "constraint:fk -> column:id",
        "function:f -> column:c",
        "function:f -> materialized-view:mv",
        "function:f -> type:my_type",
        "materialized-view:mv -> view:v",
        "policy:pol -> function:fninteger, text",
        "trigger:tr -> function:trig",
        "view:v -> table:t",
      ].sort(),
    );
    expect(snapshot.dependencies.find((d) => d.from.name === "pol")?.to.signature).toBe(
      "integer, text",
    );
  });

  test("privileges: what each named role holds, grouped, sorted, empty rows omitted", () => {
    const flags = {
      can_select: false,
      can_insert: false,
      can_update: false,
      can_delete: false,
      schema_usage: false,
    };
    const snapshot = build({
      relations: [
        relation("s", "t"),
        relation("s", "part", { kind: "p" }),
        relation("s", "p1", { is_partition: true, parent: ["s", "part"] }),
      ],
      "relation-privileges": [
        {
          page_key: "1",
          schema_name: "s",
          name: "t",
          role_name: "b",
          ...flags,
          can_update: true,
          can_select: true,
          schema_usage: true,
        },
        { page_key: "1", schema_name: "s", name: "t", role_name: "a", ...flags },
        {
          page_key: "2",
          schema_name: "s",
          name: "part",
          role_name: "b",
          ...flags,
          can_delete: true,
          schema_usage: true,
        },
        {
          page_key: "3",
          schema_name: "s",
          name: "p1",
          role_name: "b",
          ...flags,
          can_insert: true,
          schema_usage: true,
        },
      ],
      "routine-privileges": [
        {
          page_key: "4",
          schema_name: "s",
          name: "f",
          arguments: "a integer",
          role_name: "b",
          can_execute: true,
          schema_usage: true,
        },
        {
          page_key: "4",
          schema_name: "s",
          name: "g",
          arguments: "",
          role_name: "b",
          can_execute: false,
          schema_usage: false,
        },
      ],
    });
    expect(snapshot.privileges.map((p) => [p.role, p.on, p.name, p.signature, p.granted])).toEqual([
      ["b", "function", "f", "a integer", ["EXECUTE"]],
      ["b", "relation", "part", null, ["DELETE"]],
      ["b", "relation", "t", null, ["SELECT", "UPDATE"]],
      ["b", "schema", "s", null, ["USAGE"]],
    ]);
  });

  test("comments keep the object and a length bucket, never the text", () => {
    const snapshot = build({
      comments: [
        { page_key: "1", object_type: "table", object_identity: "s.t", comment_length: 5 },
        {
          page_key: "1",
          object_type: "table column",
          object_identity: "s.t.c",
          comment_length: 40,
        },
        {
          page_key: "1",
          object_type: "function",
          object_identity: "s.f(integer)",
          comment_length: 300,
        },
        { page_key: "1", object_type: "extension", object_identity: "pgcrypto", comment_length: 0 },
        { page_key: "1", object_type: "type", object_identity: "s.ty", comment_length: 1 },
      ],
    });
    expect(snapshot.comments.map((c) => [c.on.kind, c.on.name, c.length_bucket])).toEqual([
      ["column", "c", "32-127"],
      ["extension", "pgcrypto", "0"],
      ["function", "f", "128+"],
      ["table", "t", "1-7"],
      ["type", "ty", "1-7"],
    ]);
  });

  test("grants of every level, publications and default privileges", () => {
    const grantee = { grantor: "o", grantee: "g", privilege: "SELECT", grantable: true };
    const snapshot = build({
      "table-grants": [
        { page_key: "1", on_kind: "sequence", schema_name: "s", name: "q", ...grantee },
      ],
      "function-grants": [
        { page_key: "1", schema_name: "s", name: "f", arguments: "a integer", ...grantee },
      ],
      "schema-grants": [{ page_key: "1", schema_name: "s", ...grantee }],
      "database-grants": [{ name: "d", ...grantee }],
      publications: [{ page_key: "1", name: "p", owner: "o", all_tables: true }],
      "publication-schemas": [{ page_key: "1", publication_name: "p", schema_name: "s" }],
    });
    expect(snapshot.grants.map((g) => [g.on, g.schema, g.name, g.signature])).toEqual([
      ["database", null, "d", null],
      ["function", "s", "f", "a integer"],
      ["schema", null, "s", null],
      ["sequence", "s", "q", null],
    ]);
    expect(snapshot.publications[0]).toMatchObject({
      all_tables: true,
      schemas: ["s"],
      tables: [],
    });
  });

  test("a definition over the size cap is stored as null and the query is a limit-exceeded gap", () => {
    const snapshot = build(
      {
        "view-definitions": [
          { page_key: "1", schema_name: "s", name: "v", definition: "x".repeat(1024 * 1024 + 1) },
        ],
        relations: [relation("s", "v", { kind: "v" })],
      },
      [complete("view-definitions", 1), complete("relations", 1)],
    );
    expect(snapshot.relations[0]?.definition).toBeNull();
    expect(snapshot.coverage.find((c) => c.query === "view-definitions")).toEqual({
      query: "view-definitions",
      status: "limit-exceeded",
      rows: 1,
      detail: "1 over the size limit",
    });
    expect(snapshot.coverage.find((c) => c.query === "relations")?.status).toBe("complete");
  });

  describe("a field that passed the wire cap", () => {
    const gap = (snapshot: ReturnType<typeof build>, query: string, rows: number) => {
      expect(snapshot.coverage.find((c) => c.query === query)).toEqual({
        query,
        status: "limit-exceeded",
        rows,
        detail: "1 over the size limit",
      });
    };

    test("a routine with over_cap carries no body or search path and its query is limit-exceeded", () => {
      const snapshot = build(
        {
          routines: [
            {
              page_key: "1",
              schema_name: "s",
              name: "f",
              arguments: "",
              kind: "f",
              language: "sql",
              security_definer: true,
              owner: "o",
              settings: null,
              result: "void",
              body: null,
              sql_body: null,
              extension: null,
              over_cap: true,
            },
          ],
        },
        [complete("routines", 1)],
      );
      expect(snapshot.routines[0]).toMatchObject({ body: null, search_path: null });
      gap(snapshot, "routines", 1);
    });

    test("an over_cap routine with an empty source text stores no body", () => {
      const row = {
        page_key: "1",
        schema_name: "s",
        arguments: "",
        kind: "f",
        language: "sql",
        security_definer: false,
        owner: "o",
        settings: null,
        result: "void",
        sql_body: null,
        extension: null,
      };
      const snapshot = build(
        {
          routines: [
            { ...row, name: "atomic", body: "", over_cap: true },
            { ...row, name: "empty", body: "", over_cap: false },
            { ...row, name: "settings", body: "select 1", over_cap: true },
          ],
        },
        [complete("routines", 3)],
      );
      const bodies = Object.fromEntries(snapshot.routines.map((r) => [r.name, r.body]));
      expect(bodies.atomic).toBeNull();
      expect(bodies.empty).toEqual({ tokens: [] });
      expect(bodies.settings?.tokens.length).toBeGreaterThan(0);
      expect(snapshot.coverage.find((c) => c.query === "routines")).toEqual({
        query: "routines",
        status: "limit-exceeded",
        rows: 3,
        detail: "2 over the size limit",
      });
    });

    test("a policy with over_cap carries no expression and its query is limit-exceeded", () => {
      const snapshot = build(
        {
          policies: [
            {
              page_key: "1",
              schema_name: "s",
              table_name: "t",
              name: "p",
              command: "r",
              permissive: true,
              roles: [],
              using_expression: null,
              check_expression: null,
              over_cap: true,
            },
          ],
        },
        [complete("policies", 1)],
      );
      expect(snapshot.policies[0]).toMatchObject({ using: null, with_check: null });
      gap(snapshot, "policies", 1);
    });

    test("a single-page row with over_cap is dropped and its query is limit-exceeded", () => {
      const snapshot = build(
        {
          buckets: [
            { id: null, name: null, public: true, over_cap: true },
            { id: "b", name: "b", public: false, over_cap: false },
          ],
          "vault-secrets": [{ name: null, over_cap: true }],
        },
        [complete("buckets", 2), complete("vault-secrets", 1)],
      );
      expect(snapshot.buckets).toEqual([{ id: "b", name: "b", public: false }]);
      expect(snapshot.vault_secrets).toEqual([]);
      gap(snapshot, "buckets", 2);
      gap(snapshot, "vault-secrets", 1);
    });
  });

  test("canonical JSON: sorted keys, two-space indent, trailing newline; created_at is not compared", () => {
    const a = build({ schemas: [{ page_key: "1", name: "s", owner: "o", extension: null }] });
    const text = canonicalJson(a);
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.startsWith('{\n  "buckets": [],')).toBe(true);
    const keys = Object.keys(JSON.parse(text) as object);
    expect(keys).toEqual([...keys].sort());
    const later = { ...a, header: { ...a.header, created_at: "2030-01-01T00:00:00.000Z" } };
    expect(compareSnapshots(a, later)).toBe(true);
    expect(canonicalJson(a)).not.toBe(canonicalJson(later));
    expect(compareSnapshots(a, { ...a, header: { ...a.header, label: "x" } })).toBe(false);
  });

  test("relations are keyed by schema and name together: dotted names do not collide", () => {
    const policy = {
      page_key: "1",
      schema_name: "public",
      table_name: "a.b",
      name: "p",
      command: "r",
      permissive: true,
      roles: [],
      using_expression: "true",
      check_expression: null,
    };
    const snapshot = build({
      relations: [
        relation("public", "root", { kind: "p" }),
        relation("public", "a.b"),
        relation("public.a", "b", { is_partition: true, parent: ["public", "root"] }),
      ],
      policies: [policy],
      dependencies: [
        {
          page_key: "1",
          from_type: "policy",
          from_identity: 'p on public."a.b"',
          to_type: "function",
          to_identity: "public.f()",
        },
      ],
    });
    expect(snapshot.relations.map((r) => [r.schema, r.name, r.partitions])).toEqual([
      ["public", "a.b", 0],
      ["public", "root", 1],
    ]);
    expect(snapshot.policies.map((p) => [p.schema, p.table])).toEqual([["public", "a.b"]]);
    expect(snapshot.dependencies[0]?.from).toMatchObject({
      schema: "public",
      parent: "public.a.b",
    });
  });

  describe("the roll-up does not depend on the order of the rows", () => {
    const policy = (table: string, name: string, using: string) => ({
      page_key: "1",
      schema_name: "s",
      table_name: table,
      name,
      command: "r",
      permissive: true,
      roles: [],
      using_expression: using,
      check_expression: null,
    });
    const rows = (policies: ReturnType<typeof policy>[]): RowsByQuery => ({
      relations: [
        relation("s", "root", { kind: "p" }),
        relation("s", "p1", { is_partition: true, parent: ["s", "root"] }),
        relation("s", "p2", { is_partition: true, parent: ["s", "root"] }),
      ],
      policies,
    });
    const view = (snapshot: ReturnType<typeof build>) =>
      snapshot.policies.map((p) => [p.name, p.using?.tokens.map((t) => t.v).join(" ")]);

    test("two partitions with a policy of one name and different content keep both", () => {
      const first = policy("p1", "pol", "a");
      const second = policy("p2", "pol", "b");
      const forward = build(rows([first, second]));
      const backward = build(rows([second, first]));
      expect(canonicalJson(forward)).toBe(canonicalJson(backward));
      expect(view(forward)).toEqual([
        ["pol", "a"],
        ["pol", "b"],
      ]);
    });

    test("partitions with equal content under two names keep the same one in either order", () => {
      const first = policy("p1", "x", "t");
      const second = policy("p2", "y", "t");
      const forward = build(rows([first, second]));
      expect(canonicalJson(forward)).toBe(canonicalJson(build(rows([second, first]))));
      expect(view(forward)).toEqual([["x", "t"]]);
    });

    test("the root's own policy is kept with a partition's of the same name and other content", () => {
      const result = build(rows([policy("root", "pol", "a"), policy("p1", "pol", "b")]));
      expect(view(result)).toEqual([
        ["pol", "a"],
        ["pol", "b"],
      ]);
      expect(view(build(rows([policy("root", "pol", "a"), policy("p1", "other", "a")])))).toEqual([
        ["pol", "a"],
      ]);
    });
  });
});

describe("the snapshot size limit", () => {
  const size = (snapshot: object): number => Buffer.byteLength(canonicalJson(snapshot), "utf8");
  const sample = () =>
    build(
      {
        comments: Array.from({ length: 200 }, (_, i) => ({
          page_key: String(i + 1),
          object_type: "table",
          object_identity: `s.t${String(i).padStart(3, "0")}`,
          comment_length: 5,
        })),
        schemas: [{ name: "s", owner: "o", extension: null }],
      },
      [
        { query: "comments", status: "limit-exceeded", rows: 200, detail: "row limit" },
        complete("schemas", 1),
      ],
    );

  test("a snapshot under the limit is returned as it is", () => {
    const snapshot = sample();
    expect(shedToLimit(snapshot, size(snapshot))).toBe(snapshot);
  });

  test("a snapshot over it loses entries from the end of its largest list and names the gap", () => {
    const snapshot = sample();
    const limit = Math.floor(size(snapshot) * 0.6);
    const cut = shedToLimit(snapshot, limit);
    expect(size(cut)).toBeLessThanOrEqual(limit);
    expect(cut.comments.length).toBeGreaterThan(0);
    expect(cut.comments.length).toBeLessThan(200);
    expect(cut.comments).toEqual(snapshot.comments.slice(0, cut.comments.length));
    expect(cut.schemas).toEqual(snapshot.schemas);
    const left = 200 - cut.comments.length;
    expect(cut.coverage.find((entry) => entry.query === "comments")).toEqual({
      query: "comments",
      status: "limit-exceeded",
      rows: 200,
      detail: `row limit; ${String(left)} left out at the snapshot size limit`,
    });
    expect(cut.coverage.find((entry) => entry.query === "schemas")).toEqual(complete("schemas", 1));
    expect(canonicalJson(shedToLimit(sample(), limit))).toBe(canonicalJson(cut));
    expect(snapshot.comments).toHaveLength(200);
  });

  test("a routine keeps its place and loses only its body, from the end", () => {
    const base = sample();
    const snapshot = {
      ...base,
      comments: [],
      routines: Array.from({ length: 40 }, (_, i) => ({
        ...routine("s", `f${String(i).padStart(2, "0")}`, "select 1 from t where x = 1"),
        signature: String(i),
      })),
      coverage: [...base.coverage, complete("routines", 40)],
    };
    const limit = Math.floor(size(snapshot) * 0.8);
    const cut = shedToLimit(snapshot, limit);
    expect(size(cut)).toBeLessThanOrEqual(limit);
    expect(cut.routines.map((r) => r.name)).toEqual(snapshot.routines.map((r) => r.name));
    const bare = cut.routines.filter((r) => r.body === null).length;
    expect(bare).toBeGreaterThan(0);
    expect(cut.routines.slice(0, 40 - bare).every((r) => r.body !== null)).toBe(true);
    expect(cut.coverage.find((e) => e.query === "routines")).toEqual({
      query: "routines",
      status: "limit-exceeded",
      rows: 40,
      detail: `${String(bare)} left out at the snapshot size limit`,
    });
  });

  test.each(["lock-timeout", "partial"] as const)(
    "a %s entry keeps its status and gains the note",
    (status) => {
      const snapshot = sample();
      const entry = { query: "comments", status, rows: 200, detail: null };
      const cut = shedToLimit(
        { ...snapshot, coverage: [entry, ...snapshot.coverage.slice(1)] },
        Math.floor(size(snapshot) * 0.6),
      );
      const left = 200 - cut.comments.length;
      expect(cut.coverage.find((e) => e.query === "comments")).toEqual({
        ...entry,
        detail: `${String(left)} left out at the snapshot size limit`,
      });
    },
  );

  test("a snapshot that cannot be cut to the limit is returned with every sheddable list empty", () => {
    const cut = shedToLimit(sample(), 10);
    expect(cut.comments).toEqual([]);
    expect(size(cut)).toBeGreaterThan(10);
  });
});
