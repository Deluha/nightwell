import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { analyze, loadRulePack } from "../../src/index.ts";
import { defaultPrivilegeSubject, type Finding, type Subject } from "../../src/model/finding.ts";
import type { CatalogSnapshot, ObjectRef } from "../../src/model/snapshot.ts";
import { detectPlatform } from "../../src/engine/platform.ts";
import { loadShims } from "../../src/shims/load.ts";
import { markShims, selectShims } from "../../src/shims/select.ts";
import { policy, relation, routine } from "../engine/build.ts";
import { dbFinding } from "../score/build.ts";
import { SNAPSHOT_VARIANTS } from "../snapshots/paths.ts";
import {
  dependency,
  foreignKey,
  growth,
  MANAGED,
  referencing,
  snapshotWith,
  toFunction,
  toTable,
  toUserColumn,
  userTable,
} from "./build.ts";

const set = loadShims();

function select(
  snapshot: CatalogSnapshot,
  findings: Finding[] = [],
  { noBypassRole = false } = {},
) {
  return selectShims(
    set,
    snapshot,
    { findings, platform: null },
    { noBypassRole, managedSchemas: MANAGED },
  );
}
const ids = (selection: ReturnType<typeof select>) => selection.selected.map(({ id }) => id);
const because = (selection: ReturnType<typeof select>, id: string) =>
  selection.selected.find((one) => one.id === id)?.because;
const finding = (rule_id: string, extra: Partial<Finding> = {}) =>
  dbFinding("f", { rule_id, ...extra });

const HELPERS = ["roles", "auth-helpers", "self-check"];

describe("what selects a shim", () => {
  test("nothing is selected for a database that needs nothing", () => {
    const selection = select(snapshotWith(), [finding("db.test.rule")]);
    expect(selection.selected).toEqual([]);
    expect(selection.omitted).toEqual({ columns: [], keys: [] });
  });

  test("a finding of a rule the shim answers, with what it requires", () => {
    const selection = select(snapshotWith(), [finding("db.auth.helper-call")]);
    expect(ids(selection)).toEqual(HELPERS);
    expect(because(selection, "auth-helpers")).toEqual({
      rules: ["db.auth.helper-call"],
      dependencies: 0,
      required_by: ["self-check"],
    });
    expect(because(selection, "roles")?.required_by).toEqual(["auth-helpers"]);
  });

  test("a suppressed finding selects like any other", () => {
    const suppression = { reason: "r", expires: null, expired: false };
    const found = finding("db.auth.helper-call", { suppression });
    expect(ids(select(snapshotWith(), [found]))).toEqual(HELPERS);
  });

  test("a dependency on a listed object, a column counting as its table", () => {
    for (const to of [toFunction("auth", "uid"), toTable("auth", "users"), toUserColumn("id")]) {
      const selection = select(snapshotWith({ dependencies: [dependency(to)] }));
      const id = to.kind === "function" ? "auth-helpers" : "auth-users";
      expect(because(selection, id)?.dependencies).toBe(1);
    }
  });

  test("a dependency on a listed function, its argument types as a dependency prints them", () => {
    const to = { ...toFunction("nightwell_shim", "self_check"), signature: "boolean" };
    const selection = select(snapshotWith({ dependencies: [dependency(to)] }));
    expect(because(selection, "self-check")?.dependencies).toBe(1);
  });

  test("a dependency on an unlisted object of a listed schema", () => {
    const to = toFunction("extensions", "uuid_generate_v4");
    const selection = select(snapshotWith({ dependencies: [dependency(to)] }));
    expect(ids(selection)).toEqual(["roles", "auth-helpers", "extensions-schema", "self-check"]);
    expect(because(selection, "extensions-schema")?.dependencies).toBe(1);
    expect(because(selection, "auth-helpers")?.dependencies).toBe(0);
  });

  test("a dependency of an object in a managed schema selects nothing", () => {
    const dependencies = [dependency(toFunction("auth", "uid"), "storage")];
    expect(select(snapshotWith({ dependencies })).selected).toEqual([]);
  });
});

describe("the variant", () => {
  const rls = relation("public", "notes", { rls_enabled: true });
  const relations = [
    rls,
    relation("public", "open"),
    relation("auth", "sessions", { rls_enabled: true }),
    relation("public", "owned", { rls_enabled: true, extension: "x" }),
  ];
  const found = [finding("db.roles.policy-to-api-role")];

  test("is never selected without the option, nor what requires it", () => {
    expect(ids(select(snapshotWith({ relations }), found))).toEqual(HELPERS);
  });

  test("replaces its original, and the per-table policies join", () => {
    const selection = select(snapshotWith({ relations }), found, { noBypassRole: true });
    expect(ids(selection)).toEqual([
      "roles-no-bypass",
      "auth-helpers",
      "self-check",
      "no-bypass-policies",
    ]);
    expect(because(selection, "roles-no-bypass")).toEqual({
      rules: ["db.roles.policy-to-api-role"],
      dependencies: 0,
      required_by: ["auth-helpers", "no-bypass-policies"],
    });
    // Row security without a policy still gets one: a bypass role read the table.
    expect(selection.inputs.policyTables).toEqual([{ schema: "public", name: "notes" }]);
  });

  test("has no per-table policies where no table has row security", () => {
    const selection = select(snapshotWith(), found, { noBypassRole: true });
    expect(ids(selection)).toEqual(["roles-no-bypass", "auth-helpers", "self-check"]);
  });
});

describe("the user table", () => {
  const relations = [userTable({ id: "uuid", email: "text", mood: "public.mood", unused: "text" })];
  const columns = (...names: string[]) => names.map((name) => dependency(toUserColumn(name)));

  test("takes the depended columns and names the ones it cannot write", () => {
    const long = "x".repeat(64);
    const selection = select(
      snapshotWith({
        relations,
        dependencies: columns("id", "email", "mood", "gone", "ctid", long),
      }),
    );
    expect(selection.inputs.userColumns).toEqual([
      { name: "email", type: "text" },
      { name: "id", type: "uuid" },
      { name: "mood", type: "public.mood" },
    ]);
    expect(selection.omitted.columns).toEqual([
      { name: "ctid", type: null, reason: "name-not-usable" },
      { name: "gone", type: null, reason: "type-not-recorded" },
      { name: "mood", type: "public.mood", reason: "type-not-built-in" },
      { name: long, type: null, reason: "name-not-usable" },
    ]);
  });

  test("takes the referenced columns of each foreign key, and says which keys it cannot", () => {
    const constraints = [
      foreignKey("by_email", referencing("email")),
      foreignKey("by_default", "K:foreign K:key ( c ) K:references auth . users"),
      foreignKey("by_mood", referencing("mood")),
      foreignKey("unread", "K:foreign K:key ( c ) K:references auth . users ( R:x )"),
      foreignKey("elsewhere", "K:foreign K:key ( c ) K:references public . users ( id )"),
      foreignKey("twice", referencing("email", "email")),
    ];
    const snapshot = snapshotWith({
      relations,
      constraints,
      dependencies: columns("email", "mood"),
    });
    const selection = select(snapshot, [finding("db.auth.users-foreign-key")]);
    expect(selection.inputs.userKeys).toEqual([["email"], ["id"], ["mood"]]);
    expect(selection.omitted.keys.map((key) => [key.constraint, key.reason])).toEqual([
      ["unread", "definition-not-read"],
      ["elsewhere", "definition-not-read"],
      ["twice", "name-not-usable"],
      ["by_mood", "column-not-covered"],
    ]);

    const findings = constraints.map(({ name }) =>
      finding("db.auth.users-foreign-key", {
        subject: {
          kind: "constraint",
          schema: "public",
          name,
          signature: null,
          parent: "public.t",
        },
      }),
    );
    const marked = markShims(set, snapshot, findings, loadRulePack(), null);
    expect(marked.map((one) => one.shim)).toEqual([
      "auth-users",
      "auth-users",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("a finding names the shim that answers its rule", () => {
  const pack = loadRulePack();
  const snapshot = snapshotWith({
    relations: [userTable({ id: "uuid", email: "text" })],
    constraints: [
      foreignKey("t_c_fkey", referencing("email"), {
        references: { schema: "auth", table: "users" },
      }),
    ],
    dependencies: [dependency(toUserColumn("email"))],
  });

  test("only where the stand-in gets the key, for a key on another column than id", () => {
    const one = analyze(snapshot, pack).findings.find(
      ({ rule_id }) => rule_id === "db.auth.users-foreign-key",
    );
    expect(one?.shim).toBe("auth-users");
    const without = analyze({ ...snapshot, dependencies: [] }, pack).findings.find(
      ({ rule_id }) => rule_id === "db.auth.users-foreign-key",
    );
    expect(without).toBeDefined();
    expect(without?.shim).toBeUndefined();
  });

  test("never a finding of the code", () => {
    const found = finding("db.auth.helper-call", {
      location: { input: "code", file: "a.ts", line: 1, column: 1, symbol: null },
    });
    expect(markShims(set, snapshot, [found], pack, null)[0]?.shim).toBeUndefined();
  });
});

describe("a finding is marked only where the shims provide what its object needs", () => {
  const snapshot = snapshotWith({
    policies: [
      policy("public", "t", "mixed", "K:true", {
        roles: ["authenticated", "supabase_storage_admin"],
      }),
      policy("public", "t", "own", "K:true", { roles: ["authenticated", "app_worker"] }),
    ],
    default_privileges: ["supabase_admin", "postgres", "app_owner"].map((role) => ({
      role,
      schema: "public",
      object_type: "table" as const,
      grantee: "anon",
      privilege: "SELECT",
      grantable: false,
    })),
  });
  const defaults = (role: string) =>
    defaultPrivilegeSubject({
      role,
      schema: "public",
      object_type: "table",
      grantee: "anon",
      privilege: "SELECT",
    });
  const on = (
    kind: Subject["kind"],
    schema: string | null,
    name: string,
    parent: string | null,
  ) => ({
    kind,
    schema,
    name,
    signature: null,
    parent,
  });
  const policyRule = "db.roles.policy-to-api-role";
  const grantRule = "db.roles.grant-to-api-role";
  test.each<[string, string, Subject, string | undefined]>([
    [
      "a policy of a managed schema",
      policyRule,
      on("policy", "storage", "p", "storage.objects"),
      undefined,
    ],
    [
      "a trigger of a managed schema",
      "db.auth.helper-call",
      on("trigger", "realtime", "g", "realtime.messages"),
      undefined,
    ],
    [
      "a constraint of a managed schema",
      "db.auth.helper-call",
      on("constraint", "auth", "c", "auth.mine"),
      undefined,
    ],
    [
      "a grant on a table of a managed schema",
      grantRule,
      on("grant", "cron", "SELECT", "table:anon:SELECT"),
      undefined,
    ],
    [
      "a grant on a managed schema",
      grantRule,
      on("grant", null, "vault", "schema:anon:USAGE"),
      undefined,
    ],
    [
      "a grant on a schema of the user's",
      grantRule,
      on("grant", null, "app", "schema:anon:USAGE"),
      "roles",
    ],
    ["default privileges of a platform role", grantRule, defaults("supabase_admin"), undefined],
    ["default privileges of postgres", grantRule, defaults("postgres"), "roles"],
    ["default privileges of the user's role", grantRule, defaults("app_owner"), "roles"],
    [
      "a policy that also names a platform role",
      policyRule,
      on("policy", "public", "mixed", "public.t"),
      undefined,
    ],
    [
      "a policy that also names the user's role",
      policyRule,
      on("policy", "public", "own", "public.t"),
      "roles",
    ],
  ])("%s", (_case, rule, subject, shim) => {
    const [marked] = markShims(set, snapshot, [finding(rule, { subject })], loadRulePack(), null);
    expect(marked?.shim).toBe(shim);
  });
});

describe("the extensions schema is asked for", () => {
  const rule = "db.ext.schema-qualified-call";
  test.each([
    [
      "by a column type alone",
      {
        relations: [
          relation("public", "t", {
            columns: [{ name: "c", type: "extensions.citext", default: null, generated: null }],
          }),
        ],
      },
    ],
    [
      "by a function body alone",
      { routines: [routine("public", "f", "K:select extensions . digest ( S:x )")] },
    ],
  ])("%s", (_case, extra) => {
    const snapshot = snapshotWith(extra);
    const { findings } = analyze(snapshot, loadRulePack());
    const selection = select(snapshot, findings);
    expect(ids(selection)).toContain("extensions-schema");
    expect(selection.selected.find(({ id }) => id === "extensions-schema")?.because.rules).toEqual([
      rule,
    ]);
    expect(findings.find(({ rule_id }) => rule_id === rule)?.shim).toBeUndefined();
  });
});

describe("what the user table leaves aside", () => {
  test("a column that only an object of a managed schema depends on", () => {
    const snapshot = snapshotWith({
      relations: [userTable({ email: "text", phone: "text" })],
      dependencies: [
        dependency(toUserColumn("email")),
        dependency(toUserColumn("phone"), "storage"),
      ],
    });
    expect(select(snapshot).inputs.userColumns.map(({ name }) => name)).toEqual(["email"]);
  });

  test("an id the scan did not record, which is not reported as omitted", () => {
    const snapshot = snapshotWith({ dependencies: [dependency(toUserColumn("id"))] });
    expect(select(snapshot).omitted.columns).toEqual([]);
  });

  test("the platform's own keys, while a table of the user's in a managed schema is named", () => {
    const fixture = JSON.parse(
      readFileSync(SNAPSHOT_VARIANTS[17].snapshot, "utf8"),
    ) as CatalogSnapshot;
    const own = foreignKey("notes_user_fkey", referencing("id"), {
      schema: "auth",
      table: "my_notes",
    });
    const snapshot = {
      ...fixture,
      relations: [...fixture.relations, relation("auth", "my_notes")],
      constraints: [...fixture.constraints, own],
    };
    const { findings } = analyze(snapshot, loadRulePack());
    const platform = snapshot.constraints.filter(
      ({ schema, references }) => schema === "auth" && references?.table === "users",
    );
    expect(platform.length).toBeGreaterThan(1);
    const selection = select(snapshot, findings);
    expect(selection.omitted.keys.filter(({ schema }) => schema === "auth")).toEqual([
      {
        schema: "auth",
        table: "my_notes",
        constraint: "notes_user_fkey",
        columns: ["id"],
        reason: "managed-schema",
      },
    ]);
    // Without the analysis' word for it, a key of a managed schema is the platform's.
    expect(select(snapshot).omitted.keys.filter(({ schema }) => schema === "auth")).toEqual([]);
  });
});

describe("a finding whose object needs one that no shim creates", () => {
  const subject: Subject = {
    kind: "policy",
    schema: "public",
    name: "p",
    signature: null,
    parent: "public.t",
  };
  const found = finding("db.roles.policy-to-api-role", { subject });
  const needs = (to: ObjectRef, extra: Partial<CatalogSnapshot> = {}) =>
    markShims(
      set,
      snapshotWith({ dependencies: [{ from: subject, to }], ...extra }),
      [found],
      loadRulePack(),
      null,
    )[0]?.shim;
  const target = (kind: ObjectRef["kind"], schema: string | null, name: string) => ({
    kind,
    schema,
    name,
    signature: kind === "function" ? "" : null,
    parent: null,
  });

  test("is not marked, while the same object without that dependency is", () => {
    expect(needs(target("function", "storage", "foldername"))).toBeUndefined();
    expect(markShims(set, snapshotWith(), [found], loadRulePack(), null)[0]?.shim).toBe("roles");
  });

  test.each([
    ["a table of the platform", target("table", "auth", "sessions"), undefined],
    ["a column of one", { ...toUserColumn("id"), parent: "auth.sessions" }, undefined],
    ["a type of one", target("type", "auth", "oauth_client_type"), undefined],
    ["a schema no shim creates", target("schema", null, "storage"), undefined],
    ["a helper a shim creates", target("function", "auth", "uid"), "roles"],
    ["the user table", toUserColumn("id"), "roles"],
    ["a schema a shim creates", target("schema", null, "extensions"), "roles"],
    ["a function an extension brings", target("function", "extensions", "digest"), "roles"],
    ["a type in the extensions schema", target("type", "extensions", "citext"), "roles"],
    ["an object of the user's", target("function", "public", "mine"), "roles"],
  ])("by %s", (_case, to, shim) => {
    expect(needs(to)).toBe(shim);
  });

  test("by a routine of the extensions schema that belongs to no extension", () => {
    const routines = [routine("extensions", "platform_hook", "K:select")];
    expect(needs(target("function", "extensions", "platform_hook"), { routines })).toBeUndefined();
  });
});

describe("a routine whose arguments are named", () => {
  // The routine list writes `name type`, a dependency the type alone.
  const to: ObjectRef = {
    kind: "function",
    schema: "extensions",
    name: "platform_hook",
    signature: "integer",
    parent: null,
  };
  const routines = [routine("extensions", "platform_hook", "K:select", { signature: "x integer" })];
  const marked = (rule: string, subject: Subject) =>
    markShims(
      set,
      snapshotWith({ dependencies: [{ from: subject, to }], routines }),
      [finding(rule, { subject })],
      loadRulePack(),
      null,
    )[0]?.shim;

  test.each<[string, Subject]>([
    [
      "a policy",
      { kind: "policy", schema: "public", name: "p", signature: null, parent: "public.t" },
    ],
    ["a view", { kind: "view", schema: "public", name: "v", signature: null, parent: null }],
  ])("is one that no shim creates, so %s on it is not marked", (_case, subject) => {
    expect(marked("db.roles.policy-to-api-role", subject)).toBeUndefined();
  });

  test("one that an extension brings is left to the extension", () => {
    const brought = [{ ...routines[0], extension: "e" }] as typeof routines;
    const subject: Subject = {
      kind: "view",
      schema: "public",
      name: "v",
      signature: null,
      parent: null,
    };
    const snapshot = snapshotWith({ dependencies: [{ from: subject, to }], routines: brought });
    const found = finding("db.roles.policy-to-api-role", { subject });
    expect(markShims(set, snapshot, [found], loadRulePack(), null)[0]?.shim).toBe("roles");
  });
});

describe("a role the platform inventory names", () => {
  const fixture = JSON.parse(
    readFileSync(SNAPSHOT_VARIANTS[17].snapshot, "utf8"),
  ) as CatalogSnapshot;
  const pack = loadRulePack();
  const { inventory } = detectPlatform(fixture, pack.manifest, pack.inventories);
  const created = ["anon", "authenticated", "service_role"];
  const platform = fixture.roles
    .map(({ name }) => name)
    .filter((name) => name.startsWith("supabase_") && !created.includes(name));
  const entry = (role: string) => ({
    role,
    schema: "public",
    object_type: "table" as const,
    grantee: "anon",
    privilege: "SELECT",
    grantable: false,
  });
  const marks = (role: string) =>
    markShims(
      set,
      snapshotWith({ default_privileges: [entry(role)] }),
      [finding("db.roles.grant-to-api-role", { subject: defaultPrivilegeSubject(entry(role)) })],
      pack,
      inventory,
    )[0]?.shim;

  test.each([...platform, "supabase_functions_admin"])("%s gets no mark", (role) => {
    expect(marks(role)).toBeUndefined();
  });

  test.each(["postgres", "app_owner", ...created])("%s keeps it", (role) => {
    expect(marks(role)).toBe("roles");
  });

  test("a policy for public and an API role keeps it", () => {
    const snapshot = snapshotWith({
      policies: [policy("public", "t", "p", "K:true", { roles: ["public", "anon"] })],
    });
    const subject: Subject = {
      kind: "policy",
      schema: "public",
      name: "p",
      signature: null,
      parent: "public.t",
    };
    const found = finding("db.roles.policy-to-api-role", { subject });
    expect(markShims(set, snapshot, [found], pack, inventory)[0]?.shim).toBe("roles");
  });
});

describe("a function with a named argument that needs an object no shim creates", () => {
  const subject: Subject = {
    kind: "function",
    schema: "public",
    name: "f",
    signature: "a uuid",
    parent: null,
  };
  const from: ObjectRef = { ...subject, signature: "uuid" };
  const marked = (...to: ObjectRef[]) =>
    markShims(
      set,
      snapshotWith({ dependencies: to.map((one) => ({ from, to: one })) }),
      [finding("db.auth.helper-call", { subject })],
      loadRulePack(),
      null,
    )[0]?.shim;

  test("is not marked, while one that needs only the helper is", () => {
    expect(marked(toFunction("auth", "uid"))).toBe("auth-helpers");
    expect(marked(toFunction("auth", "uid"), toTable("storage", "objects"))).toBeUndefined();
  });
});

describe("the cost of marking", () => {
  /** A database with `count` routines of the user's, each depending on one of an extensions schema. */
  function large(count: number): CatalogSnapshot {
    const numbers = Array.from({ length: count }, (_, at) => at);
    return snapshotWith({
      routines: numbers.map((at) => routine("extensions", `f${at}`, "K:select")),
      dependencies: numbers.map((at) => dependency(toFunction("extensions", `f${at}`))),
    });
  }

  test("grows with the dependencies, not with their square", { timeout: 120_000 }, () => {
    const pack = loadRulePack();
    const [small, big] = [large(4000), large(64_000)];
    const ratio = growth(
      () => markShims(set, small, [], pack, null),
      () => markShims(set, big, [], pack, null),
    );
    expect(ratio).toBeLessThan(64);
  });

  /** `count` overloads of one name, each with a dependency of a policy and one on what no shim makes. */
  function overloaded(count: number): [CatalogSnapshot, Finding[]] {
    const numbers = Array.from({ length: count }, (_, at) => at);
    const overload = (at: number) => ({ ...toFunction("extensions", "f"), signature: `t${at}` });
    const snapshot = snapshotWith({
      routines: numbers.map((at) =>
        routine("extensions", "f", "K:select", { signature: `a t${at}` }),
      ),
      dependencies: numbers.flatMap((at) => [
        {
          ...dependency(overload(at)),
          from: { ...toTable("public", `p${at}`), kind: "policy" as const },
        },
        { from: overload(at), to: toTable("auth", "sessions") },
      ]),
    });
    const findings = numbers.map((at) =>
      finding("db.functions.text-body", {
        subject: {
          kind: "function",
          schema: "extensions",
          name: "f",
          signature: `a t${at}`,
          parent: null,
        },
      }),
    );
    return [snapshot, findings];
  }

  /**
   * Each argument `a x x` could be read as `x` or as `x x`: `2^width` routines, and a dependency on
   * each mix of the two readings.
   */
  function ambiguous(width: number): CatalogSnapshot {
    const numbers = Array.from({ length: 2 ** width }, (_, at) => at);
    const list = (argument: (at: number) => string) =>
      Array.from({ length: width }, (_, at) => argument(at)).join(", ");
    const signature = list(() => "a x x");
    return snapshotWith({
      routines: numbers.map(() => routine("extensions", "f", "K:select", { signature })),
      dependencies: numbers.map((mix) =>
        dependency({
          ...toFunction("extensions", "f"),
          signature: list((at) => ((mix >> at) & 1 ? "x x" : "x")),
        }),
      ),
    });
  }

  test(
    "grows with arguments that read two ways, not with every reading",
    { timeout: 120_000 },
    () => {
      const pack = loadRulePack();
      // 16 times the routines, about 23 times the text: a signature is as long as `width`.
      const [small, big] = [ambiguous(9), ambiguous(13)];
      const ratio = growth(
        () => markShims(set, small, [], pack, null),
        () => markShims(set, big, [], pack, null),
      );
      expect(ratio).toBeLessThan(64);
    },
  );

  test("grows with the overloads of one name, not with their square", { timeout: 120_000 }, () => {
    const pack = loadRulePack();
    const [small, smallFindings] = overloaded(500);
    const [big, bigFindings] = overloaded(8000);
    const ratio = growth(
      () => markShims(set, small, smallFindings, pack, null),
      () => markShims(set, big, bigFindings, pack, null),
    );
    expect(ratio).toBeLessThan(64);
  });
});
