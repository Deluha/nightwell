import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import { buildSnapshot } from "../../src/collect/snapshot.ts";
import { Redactor } from "../../src/collect/redact.ts";
import { analyze } from "../../src/engine/analyze.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { keepFromPack, pseudonymize } from "../../src/engine/pseudonymize.ts";
import { SHIM_KEY_PATTERN, SHIM_MARKER_PATTERN, type Shim } from "../../src/model/shim.ts";
import type { CatalogSnapshot, ObjectRef } from "../../src/model/snapshot.ts";
import { validateDocument } from "../../src/model/validate.ts";
import { renderTerminal } from "../../src/report/terminal.ts";
import { loadShims } from "../../src/shims/load.ts";
import { recogniseShims } from "../../src/shims/recognise.ts";
import { printedType } from "../../src/shims/sql.ts";
import { policy, relation, routine } from "../engine/build.ts";
import { dependency, growth, snapshotWith, toFunction, toTable } from "./build.ts";

const set = loadShims();
const pack = loadRulePack();
/** The shims a target can carry together: no variant beside the shim it stands in for. */
const APPLIED = set.shims.filter((shim) => shim.variant_of === null);

const schema = (name: string, owner = "o") => ({ name, owner, extension: null });
const role = (name: string, member_of: string[] = []) => ({
  name,
  superuser: false,
  bypass_rls: false,
  can_login: false,
  member_of,
  settings: [],
});
const marker = (on: ObjectRef, id: string, version: number | string = 1) => ({
  on,
  length_bucket: "8-31" as const,
  shim: `nightwell-shim:${id}:${version}`,
});
const onSchema = (name: string): ObjectRef => ({
  kind: "schema",
  schema: null,
  name,
  signature: null,
  parent: null,
});
function onObject(kind: string, name: string): ObjectRef {
  if (kind === "schema") return onSchema(name);
  const [, schemaName = "", own = "", signature] =
    /^([^.]+)\.([^(]+)(?:\((.*)\))?$/.exec(name) ?? [];
  return {
    kind: kind as ObjectRef["kind"],
    schema: schemaName,
    name: own,
    // A comment's identity writes printed type names, not the index's.
    signature: kind === "function" ? printedType(signature ?? "") : null,
    parent: null,
  };
}

const grant = (
  on: "schema" | "function" | "table",
  schemaName: string | null,
  name: string,
  grantee: string,
  signature: string | null = null,
) => ({
  on,
  schema: schemaName,
  name,
  signature,
  grantor: "nightwell_shim_owner",
  grantee,
  privilege: on === "function" ? "EXECUTE" : on === "schema" ? "USAGE" : "SELECT",
  grantable: false,
});

/** A table of the user's with one column `c` of the given printed type. */
const typed = (type: string) =>
  relation("public", "typed", {
    columns: [{ name: "c", type, default: null, generated: null }],
  });

/** A plain PostgreSQL database that carries the shims, with nothing of the user's. */
function shimmed(version = 1): CatalogSnapshot {
  const objects = APPLIED.flatMap((shim) => shim.objects.map((object) => ({ shim, ...object })));
  const schemas = objects.filter(({ kind }) => kind === "schema").map(({ name }) => name);
  const roles = objects.filter(({ kind }) => kind === "role").map(({ name }) => name);
  return snapshotWith({
    schemas: [...schemas, "public"].map((name) => schema(name)),
    // The memberships the roles shim grants, among its own roles.
    roles: roles.map((name) =>
      role(name, name === "nightwell_user_login" ? ["anon", "authenticated"] : []),
    ),
    relations: [
      relation("auth", "users", {
        owner: "nightwell_shim_owner",
        rls_enabled: true,
        columns: [{ name: "id", type: "uuid", default: null, generated: null }],
      }),
    ],
    constraints: [
      {
        schema: "auth",
        table: "users",
        name: "users_pkey",
        kind: "primary-key",
        definition: { tokens: [] },
        references: null,
      },
    ],
    routines: [
      ...["uid", "role", "email", "jwt"].map((name) =>
        routine("auth", name, "pg_catalog . current_setting ( S:request.jwt.claims )", {
          owner: "nightwell_shim_owner",
        }),
      ),
      routine("nightwell_shim", "self_check", "auth . users", {
        signature: "claims_set boolean",
        owner: "nightwell_shim_owner",
      }),
    ],
    grants: [
      ...schemas.map((name) => grant("schema", null, name, "anon")),
      ...["uid", "role", "email", "jwt"].map((name) =>
        grant("function", "auth", name, "authenticated", ""),
      ),
      grant("function", "nightwell_shim", "self_check", "anon", "claims_set boolean"),
    ],
    comments: objects
      .filter(({ kind }) => kind !== "role")
      .map(({ shim, kind, name }) => marker(onObject(kind, name), shim.id, version)),
  });
}

/** `shimmed` with a little of the user's that depends on it. */
function used(): CatalogSnapshot {
  const snapshot = shimmed();
  snapshot.relations.push(relation("public", "t", { rls_enabled: true }));
  snapshot.policies.push(
    policy("public", "t", "own", "( auth . uid ( ) ) = c", { roles: ["authenticated"] }),
  );
  snapshot.dependencies.push({
    from: { kind: "policy", schema: "public", name: "own", signature: null, parent: "public.t" },
    to: toFunction("auth", "uid"),
  });
  snapshot.routines.push(routine("public", "who", "return auth . uid ( ) ;"));
  snapshot.grants.push(grant("table", "public", "t", "anon"));
  return snapshot;
}

const installed = (snapshot: CatalogSnapshot) =>
  new Map(recogniseShims(set, snapshot).installed.map((shim) => [shim.id, shim]));
const names = (snapshot: CatalogSnapshot, id: string) =>
  installed(snapshot)
    .get(id)
    ?.dependents.map(({ kind, name }) => `${kind} ${name}`);

describe("what is recognised", () => {
  test("a variant says which shim it stands in for, and no other shim says anything", () => {
    const marked = (id: string) =>
      snapshotWith({
        schemas: [schema("nightwell_shim")],
        comments: [marker(onSchema("nightwell_shim"), id)],
      });
    expect(installed(marked("roles-no-bypass")).get("roles-no-bypass")?.variant_of).toBe("roles");
    expect(installed(marked("roles")).get("roles")).not.toHaveProperty("variant_of");
  });

  test("a marker with an unknown id marks nothing", () => {
    const snapshot = snapshotWith({
      schemas: [schema("auth")],
      comments: [marker(onSchema("auth"), "no-such-shim")],
    });
    const { objects, installed: found } = recogniseShims(set, snapshot);
    expect([found, [...objects.schemas]]).toEqual([[], []]);
    expect(analyze(snapshot, pack).platform?.deployment).toBe("unknown");
  });

  test("a marker on an object its shim does not list marks nothing", () => {
    const snapshot = snapshotWith({
      schemas: [schema("public"), schema("auth")],
      routines: [routine("public", "who", "return 1 ;")],
      comments: [
        marker(onSchema("public"), "auth-helpers"),
        marker(onSchema("auth"), "extensions-schema"),
        marker(toFunction("public", "who"), "auth-helpers"),
      ],
    });
    const { objects, installed: found } = recogniseShims(set, snapshot);
    expect(found).toEqual([]);
    expect([...objects.schemas, ...objects.functions]).toEqual([]);
  });

  test("a user's overload of a shim function is not the shim's", () => {
    const snapshot = shimmed();
    snapshot.routines.push(
      routine("nightwell_shim", "self_check", "return 1 ;", { signature: "claims_set text" }),
    );
    const { objects } = recogniseShims(set, snapshot);
    expect(objects.functions.has("nightwell_shim.self_check(claims_set boolean)")).toBe(true);
    expect(objects.functions.has("nightwell_shim.self_check(claims_set text)")).toBe(false);
  });

  test("the stand-in roles count only beside the marked schema the roles shim lists", () => {
    const snapshot = shimmed();
    snapshot.comments = snapshot.comments.filter(({ on }) => on.name !== "nightwell_shim");
    expect([...recogniseShims(set, snapshot).objects.roles]).toEqual([]);
    expect(analyze(snapshot, pack).platform?.deployment).toBe("unknown");
  });

  test("a role does not count beside a marked object that is no schema", () => {
    const [name] = ["nightwell_shim.self_check(pg_catalog.bool)"];
    const changed = {
      ...set,
      shims: set.shims.map((shim) =>
        shim.id === "roles"
          ? { ...shim, objects: [...shim.objects, { kind: "function" as const, name }] }
          : shim,
      ),
    };
    const snapshot = shimmed();
    snapshot.comments = [marker(onObject("function", name), "roles")];
    const { installed: found, objects } = recogniseShims(changed, snapshot);
    expect(found.map(({ id }) => id)).toEqual(["roles"]);
    expect([...objects.roles]).toEqual([]);
  });

  test("what a shim object's own body names gives no finding", () => {
    const snapshot = shimmed();
    const own = snapshot.routines.find(({ name }) => name === "self_check");
    if (own !== undefined)
      own.body = routine(
        "auth",
        "role",
        "pg_catalog . current_setting ( S:request.jwt.claim.sub )",
      ).body;
    expect(analyze(snapshot, pack).findings).toEqual([]);
    snapshot.comments = snapshot.comments.filter(({ on }) => on.name !== "self_check");
    expect(analyze(snapshot, pack).findings).not.toEqual([]);
  });

  test("the pseudonymiser keeps a marker", () => {
    const renamed = pseudonymize(shimmed(), keepFromPack(pack), new Uint8Array(32));
    expect(new Set(renamed.comments.map((comment) => comment.shim))).toEqual(
      new Set(shimmed().comments.map((comment) => comment.shim)),
    );
  });

  test("an older snapshot without the field loads and carries no shim", () => {
    const snapshot = shimmed();
    for (const comment of snapshot.comments) delete comment.shim;
    expect(validateDocument("snapshot", snapshot)).toEqual([]);
    expect(recogniseShims(set, snapshot).installed).toEqual([]);
    const renamed = pseudonymize(snapshot, keepFromPack(pack), new Uint8Array(32));
    expect(renamed.comments.every((comment) => !("shim" in comment))).toBe(true);
  });
});

/** Comments that resemble a marker and are none. */
const NEAR_MISSES = [
  "see nightwell-shim:roles:1",
  "nightwell-shim:roles:1\n",
  "nightwell-shim:roles:1234567",
  "nightwell-shim:Roles:1",
];

describe("the marker", () => {
  test("the query holds the model's pattern", () => {
    expect(readFileSync("queries/comments.sql", "utf8")).toContain(`'${SHIM_MARKER_PATTERN}'`);
  });

  const collected = (text: string) =>
    buildSnapshot(
      {
        comments: [
          {
            page_key: "1",
            object_type: "schema",
            object_identity: "auth",
            comment_length: text.length,
            shim: text,
          },
        ],
      },
      {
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
        coverage: [],
        redactor: new Redactor({ exact: [], prefix: [] }),
      },
    ).comments.map((comment) => comment.shim);

  test("a whole marker is kept by the collector", () => {
    expect(collected("nightwell-shim:roles:123456")).toEqual(["nightwell-shim:roles:123456"]);
  });

  test.each(NEAR_MISSES)("%j is refused by the schema and not kept by the collector", (text) => {
    const snapshot = shimmed();
    snapshot.comments = [{ on: onSchema("nightwell_shim"), length_bucket: "8-31", shim: text }];
    expect(validateDocument("snapshot", snapshot)).not.toEqual([]);
    expect(recogniseShims(set, snapshot).installed).toEqual([]);
    expect(collected(text)).toEqual([null]);
  });
});

describe("the state of an installed shim", () => {
  test("removable where nothing depends on it, in use where another installed shim does", () => {
    const found = recogniseShims(set, shimmed()).installed;
    expect(found.map(({ id }) => id)).toEqual(
      APPLIED.filter((s) => s.objects.length).map((s) => s.id),
    );
    expect(found.map(({ id, state, dependents }) => [id, state, dependents])).toEqual([
      ["roles", "in-use", []],
      ["auth-helpers", "in-use", []],
      ["extensions-schema", "removable", []],
      ["auth-users", "removable", []],
      ["self-check", "removable", []],
    ]);
  });

  test("a variant meets the requirement of the shim it stands in for", () => {
    const snapshot = shimmed();
    for (const comment of snapshot.comments) {
      comment.shim = comment.shim?.replace(":roles:", ":roles-no-bypass:") ?? null;
    }
    expect(installed(snapshot).get("roles-no-bypass")?.state).toBe("in-use");
  });

  test("a requirement holds through a shim that is not installed", () => {
    /** The states where only the listed shims are marked and nothing else of the others is there. */
    const states = (kept: string[]) => {
      const snapshot = shimmed();
      snapshot.comments = snapshot.comments.filter(({ shim }) =>
        kept.includes(shim?.split(":")[1] ?? ""),
      );
      const gone = ["auth", "extensions"];
      // Unmarked, the self check's function would be the user's, in the roles' own schema.
      if (!kept.includes("self-check")) gone.push("self_check");
      snapshot.schemas = snapshot.schemas.filter(({ name }) => !gone.includes(name));
      snapshot.relations = [];
      snapshot.constraints = [];
      snapshot.routines = snapshot.routines.filter(
        ({ schema, name }) => !gone.includes(schema) && !gone.includes(name),
      );
      snapshot.grants = snapshot.grants.filter(
        ({ name, schema }) => !gone.includes(schema ?? name) && !gone.includes(name),
      );
      return [...installed(snapshot)].map(([id, { state }]) => [id, state]);
    };
    expect(states(["roles"])).toEqual([["roles", "removable"]]);
    expect(states(["roles", "self-check"])).toEqual([
      ["roles", "in-use"],
      ["self-check", "removable"],
    ]);
  });

  test("in use, with what depends on it: recorded, in a body, a policy to a role, a grant", () => {
    expect(installed(used()).get("auth-helpers")?.state).toBe("in-use");
    expect(names(used(), "auth-helpers")).toEqual(["function who", "policy own"]);
    expect(names(used(), "roles")?.map((one) => one.split(" ")[0])).toEqual(["grant", "policy"]);
  });

  test("what stands in a shim's schema depends on it", () => {
    const snapshot = shimmed();
    snapshot.extensions = [{ name: "pgcrypto", version: "1.3", schema: "extensions" }];
    expect(names(snapshot, "extensions-schema")).toEqual(["extension pgcrypto"]);
  });

  test("a view on the stand-in table depends on the user table's shim", () => {
    const snapshot = shimmed();
    snapshot.dependencies = [dependency(toTable("auth", "users"))];
    expect(names(snapshot, "auth-users")).toEqual(["view v"]);
  });

  test("outdated wherever the shipped version is newer, its dependents still listed", () => {
    const newer = {
      ...set,
      shims: set.shims.map((shim) => ({ ...shim, version: shim.version + 1 })),
    };
    const { installed: found } = recogniseShims(newer, used());
    expect(found.map(({ state }) => state)).toEqual(found.map(() => "outdated"));
    expect(found.find(({ id }) => id === "auth-helpers")?.dependents).toHaveLength(2);
    expect(found.find(({ id }) => id === "extensions-schema")?.dependents).toEqual([]);
  });

  // Every query behind a source of dependents, written out so that one taken away fails.
  test.each([
    "comments",
    "schemas",
    "roles",
    "role-memberships",
    "relations",
    "columns",
    "routines",
    "extensions",
    "dependencies",
    "policies",
    "constraints",
    "publications",
    "publication-tables",
    "publication-schemas",
    "event-triggers",
    "database-grants",
    "schema-grants",
    "table-grants",
    "column-grants",
    "function-grants",
    "default-privileges",
    "user-mappings",
  ])("never removable while the coverage of %s is incomplete", (query) => {
    const snapshot = shimmed();
    snapshot.coverage = [{ query, status: "limit-exceeded", rows: 1, detail: null }];
    const states = recogniseShims(set, snapshot).installed.map(({ state }) => state);
    expect(new Set(states)).toEqual(new Set(["in-use"]));
  });
});

describe("what of the user's holds a shim", () => {
  const constraint = (name: string, kind: CatalogSnapshot["constraints"][number]["kind"]) => ({
    schema: "auth",
    table: "users",
    name,
    kind,
    definition: { tokens: [] },
    references: null,
  });
  const publication = (extra: Partial<CatalogSnapshot["publications"][number]>) => ({
    name: "p",
    owner: "o",
    all_tables: false,
    tables: [],
    schemas: [],
    ...extra,
  });
  const member = (snapshot: CatalogSnapshot, name: string, of: string) => {
    snapshot.roles.find((one) => one.name === name)?.member_of.push(of);
  };
  const recorded = (kind: ObjectRef["kind"], name: string, to: ObjectRef) => ({
    from: { kind, schema: "public", name, signature: null, parent: "public.t" },
    to,
  });
  const userGrant = (extra: Partial<CatalogSnapshot["grants"][number]>) => ({
    ...grant("table", "public", "t", "o"),
    grantor: "o",
    ...extra,
  });
  const entry = (extra: Partial<CatalogSnapshot["default_privileges"][number]>) => ({
    role: "o",
    schema: null,
    object_type: "table" as const,
    grantee: "o",
    privilege: "SELECT",
    grantable: false,
    ...extra,
  });
  const sequence = (schemaName: string, owner: string) =>
    relation(schemaName, "s", { kind: "sequence", owner });
  const usersTable = toTable("auth", "users");

  // The shim the removal script of which would refuse, the change, and what is listed.
  test.each<[string, string, (s: CatalogSnapshot) => unknown, string[]]>([
    [
      "a role of the user's in a stand-in role",
      "roles",
      (s) => {
        s.roles.push(role("app", ["anon"]));
      },
      ["role app"],
    ],
    [
      "a stand-in role in a role of the user's",
      "roles",
      (s) => {
        s.roles.push(role("app"));
        member(s, "anon", "app");
      },
      ["role app"],
    ],
    [
      "a publication that holds the stand-in table",
      "auth-users",
      (s) => s.publications.push(publication({ tables: [{ schema: "auth", table: "users" }] })),
      ["publication p"],
    ],
    [
      "a publication of a shim's schema",
      "extensions-schema",
      (s) => s.publications.push(publication({ schemas: ["extensions"] })),
      ["publication p"],
    ],
    [
      "a publication a stand-in role owns",
      "roles",
      (s) => s.publications.push(publication({ owner: "anon" })),
      ["publication p"],
    ],
    [
      "a check constraint on the stand-in table",
      "auth-users",
      (s) => s.constraints.push(constraint("c", "check")),
      ["constraint c"],
    ],
    [
      "a unique constraint not of the shim's name",
      "auth-users",
      (s) => s.constraints.push(constraint("users_email_key", "unique")),
      ["constraint users_email_key"],
    ],
    [
      "a foreign key on the stand-in table",
      "auth-users",
      (s) => s.constraints.push(constraint("f", "foreign-key")),
      ["constraint f"],
    ],
    [
      "an event trigger on a shim's function",
      "self-check",
      (s) =>
        s.event_triggers.push({
          name: "e",
          event: "ddl_command_end",
          routine: {
            schema: "nightwell_shim",
            name: "self_check",
            signature: "claims_set boolean",
          },
          enabled: true,
        }),
      ["event-trigger e"],
    ],
    [
      "a policy on the stand-in table",
      "auth-users",
      (s) => s.dependencies.push(recorded("policy", "p", usersTable)),
      ["policy p"],
    ],
    [
      "a trigger on the stand-in table",
      "auth-users",
      (s) => s.dependencies.push(recorded("trigger", "g", usersTable)),
      ["trigger g"],
    ],
    [
      "a table in a shim's schema",
      "extensions-schema",
      (s) => s.relations.push(relation("extensions", "mine")),
      ["table mine"],
    ],
    [
      "a function in a shim's schema",
      "extensions-schema",
      (s) => s.routines.push(routine("extensions", "mine", "return 1 ;")),
      ["function mine"],
    ],
    [
      "default privileges in a shim's schema",
      "extensions-schema",
      (s) => s.default_privileges.push(entry({ schema: "extensions" })),
      ["default-privilege table"],
    ],
    [
      "default privileges to a stand-in role",
      "roles",
      (s) => s.default_privileges.push(entry({ grantee: "anon" })),
      ["default-privilege table"],
    ],
    [
      "a database grant to a stand-in role",
      "roles",
      (s) => s.grants.push(userGrant({ on: "database", schema: null, name: "d", grantee: "anon" })),
      ["grant d"],
    ],
    [
      "a grant made by a stand-in role",
      "roles",
      (s) => s.grants.push(userGrant({ grantor: "anon" })),
      ["grant t"],
    ],
    [
      "a user mapping of a stand-in role",
      "roles",
      (s) => s.user_mappings.push({ server: "f", role: "anon" }),
      ["user-mapping f"],
    ],
    [
      "a table a stand-in role owns",
      "roles",
      (s) => s.relations.push(relation("public", "mine", { owner: "anon" })),
      ["table mine"],
    ],
    [
      "a sequence a stand-in role owns",
      "roles",
      (s) => s.relations.push(sequence("public", "anon")),
      [],
    ],
    [
      "a sequence in a shim's schema",
      "extensions-schema",
      (s) => s.relations.push(sequence("extensions", "o")),
      [],
    ],
    [
      "a column of the stand-in table's row type",
      "auth-users",
      (s) => s.relations.push(typed("auth.users")),
      ["column c"],
    ],
    [
      "a column of an array of that row type",
      "auth-users",
      (s) => s.relations.push(typed("auth.users[]")),
      ["column c"],
    ],
    [
      "a column of a type in a shim's schema",
      "extensions-schema",
      (s) => s.relations.push(typed("extensions.citext")),
      ["column c"],
    ],
    [
      "a column of an array of a quoted such type, with a modifier",
      "extensions-schema",
      (s) => s.relations.push(typed('extensions."My ""type"(3)[]')),
      ["column c"],
    ],
    [
      "a column added to another shim's table, of a type in this shim's schema",
      "extensions-schema",
      (s) => {
        const users = s.relations.find(({ name }) => name === "users");
        users?.columns.push({
          name: "c",
          type: "extensions.citext",
          default: null,
          generated: null,
        });
      },
      [],
    ],
  ])("%s", (_case, id, change, listed) => {
    // Without the requirement, so that only the change can hold the shim.
    const alone = { ...set, shims: set.shims.map((shim) => ({ ...shim, requires: [] })) };
    const of = (snapshot: CatalogSnapshot) =>
      recogniseShims(alone, snapshot).installed.find((shim) => shim.id === id);
    const snapshot = shimmed();
    expect(of(snapshot)?.state).toBe("removable");
    change(snapshot);
    expect(of(snapshot)?.state).toBe("in-use");
    expect(of(snapshot)?.dependents.map(({ kind, name }) => `${kind} ${name}`)).toEqual(listed);
  });

  test("a column of another schema's type, or of PostgreSQL's, holds no shim", () => {
    const snapshot = shimmed();
    for (const type of ["public.citext", '"extensions.x".t', "text", "public.users"]) {
      snapshot.relations.push(typed(type));
    }
    expect(installed(snapshot).get("extensions-schema")?.state).toBe("removable");
    expect(names(snapshot, "auth-users")).toEqual([]);
  });

  test("a grant on a column of a relation whose dotted name starts like a shim table's", () => {
    const snapshot = shimmed();
    snapshot.relations.push(relation("auth", "users.extra"));
    snapshot.grants.push(
      userGrant({ on: "column", schema: "auth", name: "users.extra.c", grantee: "anon" }),
    );
    expect(names(snapshot, "roles")).toEqual(["grant users.extra.c"]);
  });

  test("the cost grows with the dependencies, not with their square", { timeout: 120_000 }, () => {
    const large = (count: number): CatalogSnapshot => {
      const snapshot = shimmed();
      for (let at = 0; at < count; at++) {
        snapshot.routines.push(routine("public", `f${at}`, "return 1 ;"));
        snapshot.dependencies.push({
          from: toFunction("public", `f${at}`),
          to: toFunction("auth", "uid"),
        });
      }
      return snapshot;
    };
    const [small, big] = [large(2000), large(32_000)];
    const ratio = growth(
      () => recogniseShims(set, small),
      () => recogniseShims(set, big),
    );
    expect(ratio).toBeLessThan(64);
  });

  test(
    "the cost grows with the column grants, not with their product with the dotted relations",
    { timeout: 120_000 },
    () => {
      const large = (count: number): CatalogSnapshot => {
        const snapshot = shimmed();
        for (let at = 0; at < count; at++) {
          snapshot.relations.push(relation("auth", `users.${at}`));
          snapshot.grants.push({
            ...grant("table", "auth", `users.c${at}`, "anon"),
            on: "column" as const,
          });
        }
        return snapshot;
      };
      const [small, big] = [large(2000), large(32_000)];
      const ratio = growth(
        () => recogniseShims(set, small),
        () => recogniseShims(set, big),
      );
      expect(ratio).toBeLessThan(64);
    },
  );

  const unmark = (snapshot: CatalogSnapshot, name: string) => {
    snapshot.comments = snapshot.comments.filter(({ on }) => on.name !== name);
  };
  const only = (id: string, objects: (listed: Shim["objects"]) => Shim["objects"]) => ({
    ...set,
    shims: set.shims.map((shim) => ({
      ...shim,
      requires: [],
      objects: shim.id === id ? objects(shim.objects) : shim.objects,
    })),
  });

  // A listed object without the shim's own marker: the removal script refuses.
  test.each<[string, string, ReturnType<typeof only>, (s: CatalogSnapshot) => unknown]>([
    [
      "a schema without a comment",
      "auth-helpers",
      only("", (o) => o),
      (s) => {
        unmark(s, "auth");
      },
    ],
    [
      "a schema another shim's marker is on",
      "auth-helpers",
      only("", (o) => o),
      (s) => {
        unmark(s, "auth");
        s.comments.push(marker(onSchema("auth"), "extensions-schema"));
      },
    ],
    [
      "a function without a comment",
      "auth-helpers",
      only("auth-helpers", (o) => o.filter(({ kind }) => kind !== "schema")),
      (s) => {
        unmark(s, "uid");
      },
    ],
    [
      "a table without a comment",
      "self-check",
      only("self-check", (o) => [...o, { kind: "table", name: "public.t" }]),
      (s) => s.relations.push(relation("public", "t")),
    ],
  ])("%s holds it, nothing listed", (_case, id, changed, change) => {
    const of = (snapshot: CatalogSnapshot) =>
      recogniseShims(changed, snapshot).installed.find((shim) => shim.id === id);
    const snapshot = shimmed();
    expect(of(snapshot)?.state).toBe("removable");
    change(snapshot);
    expect(of(snapshot)).toMatchObject({ state: "in-use", dependents: [] });
  });

  test("an overload of a listed function without a comment does not hold its shim", () => {
    const snapshot = shimmed();
    snapshot.routines.push(
      routine("nightwell_shim", "self_check", "return 1 ;", { signature: "claims_set text" }),
    );
    expect(installed(snapshot).get("self-check")?.state).toBe("removable");
  });

  test("a variant's marker is not the shim's own", () => {
    const snapshot = shimmed();
    // Both list the same schema; the helpers' marker on it leaves each with one of its own.
    const changed = only("roles-no-bypass", (o) => [...o, { kind: "schema", name: "auth" }]);
    changed.shims = changed.shims.map((shim) =>
      shim.id === "roles"
        ? { ...shim, objects: [...shim.objects, { kind: "schema", name: "auth" }] }
        : shim,
    );
    unmark(snapshot, "auth");
    snapshot.comments.push(marker(onSchema("auth"), "roles-no-bypass"));
    const found = recogniseShims(changed, snapshot).installed;
    expect(found.find(({ id }) => id === "roles")?.state).toBe("in-use");
    expect(found.find(({ id }) => id === "roles-no-bypass")?.state).toBe("in-use");
  });

  test("the constraints the removal script drops with the table do not hold it", () => {
    const snapshot = shimmed();
    snapshot.constraints.push(
      constraint("users_key_1", "unique"),
      constraint("users_id_not_null", "not-null"),
    );
    expect(installed(snapshot).get("auth-users")?.state).toBe("removable");
  });

  test("the removal script exempts the model's key pattern", () => {
    expect(readFileSync("data/shims/guard.remove.sql", "utf8")).toContain(`'${SHIM_KEY_PATTERN}'`);
  });
});

describe("a marker on a platform database", () => {
  const fixture = JSON.parse(
    readFileSync("tests/snapshots/fixture-pg17.json", "utf8"),
  ) as CatalogSnapshot;
  const indexed = set.shims.flatMap((shim) =>
    shim.objects
      .filter(({ kind }) => kind !== "role")
      .map((object) => ({ id: shim.id, ...object })),
  );

  test("no set of shims creates the whole platform signature", () => {
    const { schemas, roles } = pack.manifest.platform.signature;
    const made = new Set(
      set.shims.flatMap(({ objects }) => objects.map(({ kind, name }) => `${kind} ${name}`)),
    );
    const signature = [
      ...schemas.map((name) => `schema ${name}`),
      ...roles.map((name) => `role ${name}`),
    ];
    expect(signature.filter((one) => !made.has(one))).not.toEqual([]);
  });

  test("a grant of the user's on an indexed object stays a finding", () => {
    const snapshot = structuredClone(fixture);
    snapshot.grants.push({
      ...grant("schema", null, "extensions", "anon"),
      grantor: "postgres",
      privilege: "CREATE",
    });
    snapshot.comments.push(marker(onSchema("extensions"), "extensions-schema"));
    const hit = analyze(snapshot, pack).findings.filter(
      ({ subject }) => subject.parent === "schema:anon:CREATE",
    );
    expect(hit.map(({ rule_id }) => rule_id)).toEqual(["db.roles.grant-to-api-role"]);
  });

  /** The fixture with each object present, without a comment of its own. */
  function carrying(objects: typeof indexed): CatalogSnapshot {
    const snapshot = structuredClone(fixture);
    for (const { kind, name } of objects) {
      const on = onObject(kind, name);
      if (kind === "schema" && !snapshot.schemas.some((one) => one.name === name)) {
        snapshot.schemas.push(schema(name));
      }
      const [at, own] = [on.schema ?? "", on.name];
      if (kind === "table" && !snapshot.relations.some((r) => r.schema === at && r.name === own)) {
        snapshot.relations.push(relation(at, own));
      }
      if (
        kind === "function" &&
        !snapshot.routines.some((r) => r.schema === at && r.name === own)
      ) {
        snapshot.routines.push(routine(at, own, "return 1 ;", { signature: on.signature ?? "" }));
      }
    }
    snapshot.comments = snapshot.comments.filter(
      ({ on }) => !objects.some((o) => isDeepStrictEqual(onObject(o.kind, o.name), on)),
    );
    return snapshot;
  }

  test.each<[string, typeof indexed]>([
    ...indexed.map((one): [string, typeof indexed] => [`${one.id} ${one.name}`, [one]]),
    ["all", indexed],
  ])("%s changes neither the platform nor a finding", (_case, objects) => {
    const plain = carrying(objects);
    const marked = carrying(objects);
    marked.comments.push(...objects.map((o) => marker(onObject(o.kind, o.name), o.id)));
    const before = analyze(plain, pack);
    const after = analyze(marked, pack);
    expect(after.platform?.deployment).toBe(before.platform?.deployment);
    expect(after.platform?.inventory).toBe(before.platform?.inventory);
    expect(after.findings).toEqual(before.findings);
  });
});

describe("a marker no shipped shim has", () => {
  const renamed = (snapshot: CatalogSnapshot) =>
    pseudonymize(snapshot, keepFromPack(pack), new Uint8Array(32));

  test("does not survive the pseudonymiser", () => {
    const snapshot = shimmed();
    snapshot.comments = [marker(onSchema("auth"), "acme-billing")];
    expect(renamed(snapshot).comments.map(({ shim }) => shim)).toEqual([null]);
  });

  test("the shipped shims are recognised alike before and after", () => {
    const snapshot = shimmed();
    snapshot.constraints.push({
      schema: "auth",
      table: "users",
      name: "users_key_1",
      kind: "unique",
      definition: { tokens: [] },
      references: null,
    });
    const before = analyze(snapshot, pack);
    const after = analyze(renamed(snapshot), pack);
    expect(after.installed_shims).toEqual(before.installed_shims);
    expect(after.platform).toEqual(before.platform);
  });

  test.each([
    ["nightwell-shim:roles:1", true],
    ["nightwell-shim:roles:2", false],
    ["nightwell-shim:roles:0", false],
    ["nightwell-shim:roles:01", false],
    ["nightwell-shim:roles:1:acme", false],
  ])("the marker %s is kept: %s", (text, kept) => {
    const snapshot = shimmed();
    snapshot.comments = [{ on: onSchema("auth"), length_bucket: "8-31", shim: text }];
    expect(renamed(snapshot).comments.map(({ shim }) => shim)).toEqual([kept ? text : null]);
  });

  // A function named like the shim's is the shim's only as the shim declares it.
  test.each([
    ["customer_name text", false],
    ["customer_name boolean", false],
    ["claims_set boolean", true],
    ["boolean", true],
    ["claims_set boolean, OUT public.payroll_type", false],
    ["boolean, OUT hr.salary_band", false],
    ["claims_set payroll boolean", false],
    ["hr.payroll boolean", false],
    ["/*payroll*/ boolean", false],
    ["claims_set 'payroll' boolean", false],
  ])("the arguments %s of a function named like a shim's are kept: %s", (signature, kept) => {
    const snapshot = shimmed();
    const own = { schema: "nightwell_shim", name: "self_check", signature };
    snapshot.routines = [routine(own.schema, own.name, "return 1 ;", { signature })];
    snapshot.grants = [grant("function", own.schema, own.name, "anon", signature)];
    snapshot.dependencies = [
      { from: { kind: "function", ...own, parent: null }, to: toFunction("auth", "uid") },
    ];
    for (const one of snapshot.routines) one.result_type = "TABLE(payroll text)";
    const after = renamed(snapshot);
    const [made] = after.routines;
    const written = [
      made?.signature,
      after.grants[0]?.signature,
      after.dependencies[0]?.from.signature,
    ];
    expect(written.map((one) => one === signature)).toEqual([kept, kept, kept]);
    // Its result type is the user's either way: no shim is recognised by it.
    expect(JSON.stringify(after)).not.toMatch(/payroll|salary_band/);
  });

  test("a name that reads like a shim function's signature keeps none of the signature", () => {
    const snapshot = shimmed();
    const own = { schema: "auth", name: 'uid(OUT "', signature: "public.payroll_type)" };
    snapshot.routines = [routine(own.schema, own.name, "return 1 ;", own)];
    snapshot.grants = [grant("function", own.schema, own.name, "anon", own.signature)];
    snapshot.dependencies = [
      { from: { kind: "function", ...own, parent: null }, to: toFunction("auth", "uid") },
    ];
    expect(JSON.stringify(renamed(snapshot))).not.toContain("payroll");
  });

  const columnGrant = (name: string) => ({
    ...grant("table", "auth", name, "anon"),
    on: "column" as const,
  });
  const held = (name: string, columns: string[] = []) =>
    relation("auth", name, {
      columns: columns.map((one) => ({ name: one, type: "text", default: null, generated: null })),
    });

  test.each<[string, ReturnType<typeof held>[]]>([
    ["listed", [held("users"), held("users.payroll")]],
    ["not listed", [held("users")]],
    [
      "listed beside one that has such a column",
      [held("users", ["payroll.c"]), held("users.payroll")],
    ],
  ])("a column grant on a dotted relation that is %s keeps no name of it", (_case, relations) => {
    const snapshot = shimmed();
    snapshot.relations = relations;
    snapshot.grants = [columnGrant("users.payroll.c")];
    expect(renamed(snapshot).grants[0]?.name).not.toContain("payroll");
  });

  test("a column grant on a shim's table keeps its name", () => {
    const snapshot = shimmed();
    snapshot.grants = [columnGrant("users.id")];
    expect(renamed(snapshot).grants[0]?.name).toBe("users.id");
  });

  test("a key's number past the constraints of its table does not survive", () => {
    const snapshot = shimmed();
    const key = (name: string) => ({
      schema: "auth",
      table: "users",
      name,
      kind: "unique" as const,
      definition: { tokens: [] },
      references: null,
    });
    snapshot.constraints = [key("users_key_1"), key("users_key_990017"), key("users_key_01")];
    const kept = renamed(snapshot).constraints.map(({ name }) => name);
    expect(kept.filter((name) => name.startsWith("users_key_"))).toEqual(["users_key_1"]);
  });
});

describe("the report on a target that carries the shims", () => {
  test("is not the platform and finds nothing on a shim object", () => {
    const report = analyze(shimmed(), pack);
    expect(report.platform?.deployment).toBe("not-supabase");
    expect(report.findings).toEqual([]);
    expect(report.rules).toEqual([]);
    expect(validateDocument("report", report)).toEqual([]);
  });

  test("keeps the findings of the user's objects, each naming its shim", () => {
    const report = analyze(used(), pack);
    expect(report.platform?.deployment).toBe("not-supabase");
    expect(new Set(report.findings.map(({ subject }) => subject.schema))).toEqual(
      new Set(["public"]),
    );
    expect(report.findings.some(({ shim }) => shim === "auth-helpers")).toBe(true);
    expect(validateDocument("report", report)).toEqual([]);
  });

  test("lists each installed shim on one terminal line", () => {
    const snapshot = shimmed();
    snapshot.extensions = [{ name: "pgcrypto", version: "1.3", schema: "extensions" }];
    const text = renderTerminal(analyze(snapshot, pack), { width: 120 });
    expect(text).toContain(
      "Installed shims\n  roles  version 1  in use: no dependent object is listed",
    );
    expect(text).toContain("auth-users  version 1  removable: 0 objects depend on it");
    expect(text).toContain("extensions-schema  version 1  in use: 1 object depends on it");
  });

  test("a platform database's report does not change with the new null fields", () => {
    const fixture = JSON.parse(
      readFileSync("tests/snapshots/fixture-pg17.json", "utf8"),
    ) as CatalogSnapshot;
    const without = {
      ...fixture,
      comments: fixture.comments.map(({ on, length_bucket }) => ({ on, length_bucket })),
    };
    const nulls = {
      ...fixture,
      comments: fixture.comments.map((comment) => ({ ...comment, shim: null })),
    };
    const report = analyze(nulls, pack);
    expect(report.installed_shims).toBeUndefined();
    expect(JSON.stringify(report)).toBe(JSON.stringify(analyze(without, pack)));
  });
});
