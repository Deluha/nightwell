import { describe, expect, test } from "vitest";
import { analyze } from "../../src/engine/analyze.ts";
import { detectPlatform } from "../../src/engine/platform.ts";
import type { PlatformInventory } from "../../src/model/inventory.ts";
import type { Matcher, PackManifest, Rule, RulePack } from "../../src/model/rule.ts";
import type { CoverageStatus } from "../../src/model/enumerations.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { emptySnapshot, NO_DIGEST, relation, routine, toks } from "./build.ts";

const manifest = (): PackManifest => ({
  schema_version: 1,
  pack_version: "0.1.0",
  pack_format_version: 1,
  verified_against: { cli: "1", images: [], sdk: [] },
  platform: {
    connection: { password_placeholders: [], platform_hosts: [], hints: [] },
    managed_schemas: ["auth", "storage"],
    tooling_schemas: [],
    signature: { schemas: ["auth", "storage"], roles: ["anon", "service"] },
    exposed_schemas_default: ["public"],
    exposed_schemas_setting: "s.schemas",
    hosted_reference: "none",
  },
  files: [],
  changelog: [],
});

const inventory = (extra: Partial<PlatformInventory> = {}): PlatformInventory => ({
  inventory_format_version: 1,
  image: "platform/image:17.1",
  fingerprint: {
    server_version_num: 170001,
    extensions: [{ name: "pgcrypto", version: "1.3" }],
    auth_migration: "100",
    storage_migration: "s-1",
  },
  objects: [],
  database_grants: [],
  ...extra,
});

const fingerprintFor = (serverVersionNum: number): PlatformInventory["fingerprint"] => ({
  ...inventory().fingerprint,
  server_version_num: serverVersionNum,
});

/** A scan of a platform database that equals the inventory above. */
function platformSnapshot(): CatalogSnapshot {
  const snapshot = emptySnapshot();
  snapshot.header.server_version_num = 170001;
  snapshot.schemas = ["auth", "storage", "public"].map((name) => ({
    name,
    owner: "o",
    extension: null,
  }));
  snapshot.roles = ["anon", "service", "other"].map((name) => ({
    name,
    superuser: false,
    bypass_rls: false,
    can_login: false,
    member_of: [],
    settings: [],
  }));
  snapshot.extensions = [{ name: "pgcrypto", version: "1.3", schema: "public" }];
  snapshot.platform_migrations = { auth: "100", storage: "s-1" };
  snapshot.coverage = ["schemas", "roles", "auth-migration", "storage-migration"].map((query) => ({
    query,
    status: "complete",
    rows: 1,
    detail: null,
  }));
  return snapshot;
}

const detect = (snapshot: CatalogSnapshot, inventories: PlatformInventory[] = [inventory()]) =>
  detectPlatform(snapshot, manifest(), inventories);

function gap(
  snapshot: CatalogSnapshot,
  query: string,
  status: CoverageStatus = "no-privilege",
): void {
  snapshot.coverage = snapshot.coverage.map((entry) =>
    entry.query === query ? { ...entry, status, rows: 0 } : entry,
  );
}

describe("detectPlatform: the deployment", () => {
  test("the report carries the manifest's hosted reference", () => {
    const dated = manifest();
    dated.platform.hosted_reference = "2026-12-10";
    expect(detectPlatform(platformSnapshot(), dated, []).platform.hosted_reference).toBe(
      "2026-12-10",
    );
  });

  test("every signature schema and role, and no platform host: self-hosted or local", () => {
    expect(detect(platformSnapshot()).platform).toEqual({
      deployment: "self-hosted-or-local",
      basis: ["signature-schemas", "signature-roles"],
      inventory: "matched",
      hosted_reference: "none",
    });
  });

  test("the platform host makes it hosted, and the basis says so", () => {
    const snapshot = platformSnapshot();
    snapshot.header.platform_host = true;
    expect(detect(snapshot).platform).toEqual({
      deployment: "hosted",
      basis: ["signature-schemas", "signature-roles", "platform-host"],
      inventory: "matched",
      hosted_reference: "none",
    });
  });

  test("no signature schema and no signature role: not Supabase, and no inventory", () => {
    const snapshot = platformSnapshot();
    snapshot.header.platform_host = true;
    snapshot.schemas = snapshot.schemas.filter((schema) => schema.name === "public");
    snapshot.roles = snapshot.roles.filter((role) => role.name === "other");
    expect(detect(snapshot)).toEqual({
      platform: {
        deployment: "not-supabase",
        basis: ["signature-schemas", "signature-roles"],
        inventory: "none",
        hosted_reference: "none",
      },
      inventory: null,
    });
  });

  test.each([
    ["a schema is missing", (s: CatalogSnapshot) => (s.schemas = s.schemas.slice(1))],
    ["a role is missing", (s: CatalogSnapshot) => (s.roles = s.roles.slice(1))],
    ["only the schemas are present", (s: CatalogSnapshot) => (s.roles = [])],
  ])("a partial signature is unknown (%s)", (_, change) => {
    const snapshot = platformSnapshot();
    change(snapshot);
    expect(detect(snapshot).platform).toMatchObject({
      deployment: "unknown",
      inventory: "none",
      hosted_reference: "none",
    });
  });

  test.each(["schemas", "roles"])("a coverage gap on the %s query is unknown", (query) => {
    const snapshot = platformSnapshot();
    gap(snapshot, query);
    expect(detect(snapshot).platform).toMatchObject({
      deployment: "unknown",
      inventory: "none",
      hosted_reference: "none",
    });
  });

  test("a gap on a query that decides nothing here leaves the deployment alone", () => {
    const snapshot = platformSnapshot();
    gap(snapshot, "comments");
    expect(detect(snapshot).platform.deployment).toBe("self-hosted-or-local");
  });
});

describe("detectPlatform: the inventory", () => {
  test("no inventory in the pack: none", () => {
    expect(detect(platformSnapshot(), [])).toEqual({
      platform: {
        deployment: "self-hosted-or-local",
        basis: ["signature-schemas", "signature-roles"],
        inventory: "none",
        hosted_reference: "none",
      },
      inventory: null,
    });
  });

  test("an equal fingerprint and the same major: matched, with that inventory", () => {
    const chosen = inventory();
    expect(detect(platformSnapshot(), [chosen])).toMatchObject({
      platform: { inventory: "matched" },
      inventory: chosen,
    });
  });

  test("an extension the user installed is not compared; one the inventory lists is", () => {
    const extra = platformSnapshot();
    extra.extensions.push({ name: "mine", version: "9", schema: "public" });
    expect(detect(extra).platform.inventory).toBe("matched");
    const newer = platformSnapshot();
    newer.extensions = [{ name: "pgcrypto", version: "1.4", schema: "public" }];
    expect(detect(newer).platform.inventory).toBe("differs");
    const missing = platformSnapshot();
    missing.extensions = [];
    expect(detect(missing).platform.inventory).toBe("differs");
  });

  test("an incomplete read of the extensions claims neither a match nor a difference", () => {
    for (const status of ["limit-exceeded", "partial", "no-privilege"] as const) {
      const snapshot = platformSnapshot();
      snapshot.extensions = [];
      snapshot.coverage.push({ query: "extensions", status, rows: 0, detail: null });
      expect(detect(snapshot)).toMatchObject({ platform: { inventory: "none" }, inventory: null });
    }
    const complete = platformSnapshot();
    complete.coverage.push({ query: "extensions", status: "complete", rows: 1, detail: null });
    expect(detect(complete).platform.inventory).toBe("matched");
  });

  test.each([
    ["the server's minor version", (s: CatalogSnapshot) => (s.header.server_version_num = 170002)],
    ["the auth migration", (s: CatalogSnapshot) => (s.platform_migrations.auth = "101")],
    ["the storage migration", (s: CatalogSnapshot) => (s.platform_migrations.storage = "s-2")],
  ])("%s differs: differs", (_, change) => {
    const snapshot = platformSnapshot();
    change(snapshot);
    expect(detect(snapshot).platform.inventory).toBe("differs");
  });

  test("a different major uses the nearest inventory, and differs", () => {
    const sixteen = inventory({ image: "i:16", fingerprint: fingerprintFor(160001) });
    const fifteen = inventory({ image: "i:15", fingerprint: fingerprintFor(150001) });
    const snapshot = platformSnapshot();
    snapshot.header.server_version_num = 170001;
    const near = detect(snapshot, [fifteen, sixteen]);
    expect(near.inventory).toBe(sixteen);
    expect(near.platform.inventory).toBe("differs");
    const seventeen = inventory();
    expect(detect(snapshot, [fifteen, sixteen, seventeen]).inventory).toBe(seventeen);
  });

  test("two inventories as near as each other: the newer major is chosen", () => {
    const fifteen = inventory({ image: "i:15", fingerprint: fingerprintFor(150001) });
    const seventeen = inventory();
    const snapshot = platformSnapshot();
    snapshot.header.server_version_num = 160001;
    for (const listed of [
      [fifteen, seventeen],
      [seventeen, fifteen],
    ]) {
      const chosen = detect(snapshot, listed);
      expect(chosen.inventory).toBe(seventeen);
      expect(chosen.platform.inventory).toBe("differs");
    }
  });

  test("two inventories of one major: the one that matches is chosen", () => {
    const older = inventory({
      image: "i:old",
      fingerprint: { ...inventory().fingerprint, auth_migration: "90" },
    });
    const current = inventory({ image: "i:current" });
    expect(detect(platformSnapshot(), [current, older]).inventory).toBe(current);
    expect(detect(platformSnapshot(), [older, current]).inventory).toBe(current);
  });

  test.each([
    ["auth", "auth-migration", "auth-migration-unread"],
    ["storage", "storage-migration", "storage-migration-unread"],
  ] as const)("the %s migration unread: not compared, named in the basis", (part, query, basis) => {
    const snapshot = platformSnapshot();
    snapshot.platform_migrations[part] = null;
    gap(snapshot, query);
    const { platform } = detect(snapshot);
    expect(platform.basis).toEqual(["signature-schemas", "signature-roles", basis]);
    expect(platform.inventory).toBe("matched");
    snapshot.header.platform_host = true;
    expect(detect(snapshot).platform.basis).toEqual([
      "signature-schemas",
      "signature-roles",
      "platform-host",
      basis,
    ]);
  });

  test("both migrations unread: both are named, and what was read still decides", () => {
    const snapshot = platformSnapshot();
    snapshot.platform_migrations = { auth: null, storage: null };
    gap(snapshot, "auth-migration");
    gap(snapshot, "storage-migration", "relation-absent");
    snapshot.extensions = [{ name: "pgcrypto", version: "1.4", schema: "public" }];
    expect(detect(snapshot).platform).toEqual({
      deployment: "self-hosted-or-local",
      basis: [
        "signature-schemas",
        "signature-roles",
        "auth-migration-unread",
        "storage-migration-unread",
      ],
      inventory: "differs",
      hosted_reference: "none",
    });
  });

  test("a migration that is empty but whose query was complete is compared, and differs", () => {
    const snapshot = platformSnapshot();
    snapshot.platform_migrations.auth = null;
    const { platform } = detect(snapshot);
    expect(platform.basis).toEqual(["signature-schemas", "signature-roles"]);
    expect(platform.inventory).toBe("differs");
  });
});

describe("the engine with an inventory", () => {
  const rule = (id: string, match: Matcher): Rule => ({
    id,
    title: id,
    area: "auth",
    category: "object-reference",
    severity: "needs-replacement",
    tie_kind: "open-source-service",
    status: "stable",
    since: "0.1.0",
    verified: "2026-12-02",
    component: { name: "c", licence: "l" },
    rationale: "r",
    resolution: "s",
    message: "{subject} is in {matched}",
    sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
    match,
  });
  const rules = [
    rule("db.auth.in-managed", { "in-schema": { exact: ["auth", "storage"] } }),
    rule("db.auth.grant", { "names-role": { exact: "anon" } }),
    rule("db.auth.column", { "subject-kind": ["column"] }),
  ];
  const listed = [
    { kind: "function", schema: "auth", name: "listed", signature: "", parent: null },
    { kind: "table", schema: "storage", name: "listed_table", signature: null, parent: null },
  ] as const;
  const pack = (inventories: PlatformInventory[]): RulePack => ({
    manifest: manifest(),
    rules,
    inventories,
    digest: NO_DIGEST,
    external: [],
  });
  const scan = (): CatalogSnapshot => {
    const snapshot = platformSnapshot();
    snapshot.routines = [routine("auth", "listed", null), routine("auth", "added", null)];
    snapshot.relations = [relation("storage", "listed_table"), relation("storage", "added_table")];
    snapshot.grants = [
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
        on: "database",
        schema: null,
        name: "db",
        signature: null,
        grantor: "g",
        grantee: "anon",
        privilege: "CREATE",
        grantable: false,
      },
    ];
    return snapshot;
  };
  const withListed = (extra: Partial<PlatformInventory> = {}): PlatformInventory =>
    inventory({
      objects: [...listed],
      database_grants: [{ grantee: "anon", privilege: "CONNECT" }],
      ...extra,
    });
  const seen = (report: ReturnType<typeof analyze>) =>
    report.findings
      .map(
        (f) =>
          `${f.rule_id} ${f.subject.kind} ${f.subject.name} ${f.subject.parent ?? ""} ${f.confidence}`,
      )
      .sort();

  test("no inventory selected: every object of a managed schema is skipped, as before", () => {
    const report = analyze(scan(), pack([]));
    expect(report.platform?.inventory).toBe("none");
    expect(seen(report)).toEqual([
      "db.auth.grant grant db database:anon:CONNECT certain",
      "db.auth.grant grant db database:anon:CREATE certain",
    ]);
  });

  test("a matched inventory skips what it lists and reports what it does not", () => {
    const report = analyze(scan(), pack([withListed()]));
    expect(report.platform?.inventory).toBe("matched");
    expect(seen(report)).toEqual([
      "db.auth.grant grant db database:anon:CREATE certain",
      "db.auth.in-managed function added  certain",
      "db.auth.in-managed table added_table  certain",
    ]);
  });

  test("a tooling schema's objects stay the platform's when the inventory lacks them", () => {
    const base = manifest();
    const tooled: RulePack = {
      manifest: {
        ...base,
        platform: {
          ...base.platform,
          managed_schemas: ["auth", "storage", "tool"],
          tooling_schemas: ["tool"],
        },
      },
      rules: [rule("db.auth.in-managed", { "in-schema": { exact: ["storage", "tool"] } })],
      inventories: [withListed()],
      digest: NO_DIGEST,
      external: [],
    };
    const snapshot = scan();
    snapshot.relations = [relation("tool", "history"), relation("storage", "added_table")];
    snapshot.constraints = [
      {
        schema: "tool",
        table: "history",
        name: "history_check",
        kind: "check",
        definition: toks("c"),
        references: null,
      },
    ];
    snapshot.grants.push({
      on: "schema",
      schema: "tool",
      name: "tool",
      signature: null,
      grantor: "g",
      grantee: "anon",
      privilege: "USAGE",
      grantable: false,
    });
    const report = analyze(snapshot, tooled);
    expect(seen(report)).toEqual(["db.auth.in-managed table added_table  certain"]);
  });

  test("a differing inventory caps what was admitted by its absence, and nothing else", () => {
    const snapshot = scan();
    snapshot.platform_migrations.auth = "101";
    snapshot.policies = [];
    const report = analyze(snapshot, pack([withListed()]));
    expect(report.platform?.inventory).toBe("differs");
    expect(seen(report)).toEqual([
      "db.auth.grant grant db database:anon:CREATE probable",
      "db.auth.in-managed function added  probable",
      "db.auth.in-managed table added_table  probable",
    ]);
  });

  test("a finding on an ordinary subject is not capped when the inventory differs", () => {
    const snapshot = scan();
    snapshot.platform_migrations.auth = "101";
    snapshot.relations.push(relation("public", "mine"));
    snapshot.grants.push({
      on: "table",
      schema: "public",
      name: "mine",
      signature: null,
      grantor: "g",
      grantee: "anon",
      privilege: "SELECT",
      grantable: false,
    });
    const report = analyze(snapshot, pack([withListed()]));
    expect(seen(report)).toContain("db.auth.grant grant mine table:anon:SELECT certain");
  });

  test("a table a person added to a managed schema brings its grants and columns with it", () => {
    const snapshot = scan();
    snapshot.relations = [
      relation("storage", "added_table", {
        columns: [{ name: "c", type: "text", default: null, generated: null }],
      }),
    ];
    snapshot.grants.push({
      on: "table",
      schema: "storage",
      name: "added_table",
      signature: null,
      grantor: "g",
      grantee: "anon",
      privilege: "SELECT",
      grantable: false,
    });
    const report = analyze(snapshot, pack([withListed()]));
    expect(seen(report)).toContain("db.auth.grant grant added_table table:anon:SELECT certain");
  });

  test("the columns of a table admitted by its absence are capped with it when the inventory differs", () => {
    const snapshot = scan();
    snapshot.platform_migrations.auth = "101";
    snapshot.relations = [
      relation("storage", "added_table", {
        columns: [{ name: "c", type: "text", default: null, generated: null }],
      }),
      relation("public", "mine", {
        columns: [{ name: "d", type: "text", default: null, generated: null }],
      }),
    ];
    const report = analyze(snapshot, pack([withListed()]));
    expect(seen(report).filter((line) => line.includes("db.auth.column"))).toEqual([
      "db.auth.column column c storage.added_table probable",
      "db.auth.column column d public.mine certain",
    ]);
  });

  describe("what hangs on a table, and the closure", () => {
    const kinds = rule("db.auth.kinds", {
      "subject-kind": ["constraint", "publication-table", "column-default", "default-privilege"],
    });
    const calls = rule("db.auth.uses-uid", { "calls-routine": { exact: "auth.uid" } });
    const wider = (inventories: PlatformInventory[]): RulePack => {
      const base = manifest();
      return {
        manifest: {
          ...base,
          platform: { ...base.platform, managed_schemas: ["auth", "storage", "extensions"] },
        },
        rules: [...rules, kinds, calls],
        inventories,
        digest: NO_DIGEST,
        external: [],
      };
    };
    const hung = (report: ReturnType<typeof analyze>) =>
      seen(report).filter((line) => line.startsWith("db.auth.kinds"));
    const withParts = (): CatalogSnapshot => {
      const snapshot = scan();
      snapshot.relations = [
        relation("storage", "listed_table"),
        relation("storage", "added_table", {
          columns: [{ name: "c", type: "text", default: toks("N:1"), generated: null }],
        }),
      ];
      snapshot.constraints = ["listed_table", "added_table"].map((table) => ({
        schema: "storage",
        table,
        name: `${table}_check`,
        kind: "check",
        definition: toks("c"),
        references: null,
      }));
      snapshot.publications = [
        {
          name: "pub",
          owner: "o",
          all_tables: false,
          tables: [
            { schema: "storage", table: "listed_table" },
            { schema: "storage", table: "added_table" },
          ],
          schemas: [],
        },
      ];
      snapshot.default_privileges = ["storage", "public"].map((schema) => ({
        role: "r",
        schema,
        object_type: "table",
        grantee: "g",
        privilege: "SELECT",
        grantable: false,
      }));
      return snapshot;
    };

    test("a constraint and a publication membership of a table the inventory lists are skipped; of an admitted table, reported", () => {
      const report = analyze(withParts(), wider([withListed()]));
      expect(report.platform?.inventory).toBe("matched");
      expect(hung(report)).toEqual([
        "db.auth.kinds column-default c storage.added_table certain",
        "db.auth.kinds constraint added_table_check storage.added_table certain",
        "db.auth.kinds default-privilege table r:g:SELECT certain",
        "db.auth.kinds default-privilege table r:g:SELECT certain",
        "db.auth.kinds publication-table added_table pub certain",
      ]);
    });

    test("under differs they are capped with their table, and column-default and default-privilege too", () => {
      const snapshot = withParts();
      snapshot.platform_migrations.auth = "101";
      const report = analyze(snapshot, wider([withListed()]));
      expect(report.platform?.inventory).toBe("differs");
      expect(hung(report)).toEqual([
        "db.auth.kinds column-default c storage.added_table probable",
        "db.auth.kinds constraint added_table_check storage.added_table probable",
        "db.auth.kinds default-privilege table r:g:SELECT certain",
        "db.auth.kinds default-privilege table r:g:SELECT probable",
        "db.auth.kinds publication-table added_table pub probable",
      ]);
    });

    test("a finding the closure makes on an admitted caller is capped, as a direct one is", () => {
      const snapshot = scan();
      snapshot.platform_migrations.auth = "101";
      snapshot.routines.push(routine("public", "helper", null));
      snapshot.relations = [
        relation("extensions", "view_of_helper", {
          kind: "view",
          definition: toks("K:select public . helper ( )"),
        }),
      ];
      snapshot.dependencies = [
        {
          from: { kind: "function", schema: "public", name: "helper", signature: "", parent: null },
          to: { kind: "function", schema: "auth", name: "uid", signature: "", parent: null },
        },
      ];
      const lines = (report: ReturnType<typeof analyze>) =>
        seen(report).filter((line) => line.startsWith("db.auth.uses-uid"));
      const differs = analyze(snapshot, wider([withListed()]));
      expect(differs.platform?.inventory).toBe("differs");
      expect(lines(differs)).toEqual([
        "db.auth.uses-uid function helper  certain",
        "db.auth.uses-uid view view_of_helper  probable",
      ]);
      snapshot.platform_migrations.auth = "100";
      expect(lines(analyze(snapshot, wider([withListed()])))).toEqual([
        "db.auth.uses-uid function helper  certain",
        "db.auth.uses-uid view view_of_helper  certain",
      ]);
    });
  });

  test("an inventory the pack carries is not used for a database that is not Supabase", () => {
    const snapshot = scan();
    snapshot.schemas = [];
    snapshot.roles = [];
    const report = analyze(snapshot, pack([withListed()]));
    expect(report.platform).toMatchObject({
      deployment: "not-supabase",
      inventory: "none",
      hosted_reference: "none",
    });
    expect(seen(report).filter((line) => line.includes("in-managed"))).toEqual([]);
  });
});
