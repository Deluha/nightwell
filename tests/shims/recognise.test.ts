import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { buildSnapshot } from "../../src/collect/snapshot.ts";
import { Redactor } from "../../src/collect/redact.ts";
import { analyze } from "../../src/engine/analyze.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { keepFromPack, pseudonymize } from "../../src/engine/pseudonymize.ts";
import { SHIM_MARKER_PATTERN } from "../../src/model/shim.ts";
import type { CatalogSnapshot, ObjectRef } from "../../src/model/snapshot.ts";
import { validateDocument } from "../../src/model/validate.ts";
import { renderTerminal } from "../../src/report/terminal.ts";
import { loadShims } from "../../src/shims/load.ts";
import { recogniseShims } from "../../src/shims/recognise.ts";
import { printedType } from "../../src/shims/sql.ts";
import { policy, relation, routine } from "../engine/build.ts";
import { dependency, snapshotWith, toFunction, toTable } from "./build.ts";

const set = loadShims();
const pack = loadRulePack();
/** The shims a target can carry together: no variant beside the shim it stands in for. */
const APPLIED = set.shims.filter((shim) => shim.variant_of === null);

const schema = (name: string, owner = "o") => ({ name, owner, extension: null });
const role = (name: string) => ({
  name,
  superuser: false,
  bypass_rls: false,
  can_login: false,
  member_of: [],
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

/** A plain PostgreSQL database that carries the shims, with nothing of the user's. */
function shimmed(version = 1): CatalogSnapshot {
  const objects = APPLIED.flatMap((shim) => shim.objects.map((object) => ({ shim, ...object })));
  const schemas = objects.filter(({ kind }) => kind === "schema").map(({ name }) => name);
  const roles = objects.filter(({ kind }) => kind === "role").map(({ name }) => name);
  return snapshotWith({
    schemas: [...schemas, "public"].map((name) => schema(name)),
    roles: roles.map(role),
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
  test("removable where nothing of the user's depends on it", () => {
    const found = recogniseShims(set, shimmed()).installed;
    expect(found.map(({ id }) => id)).toEqual(
      APPLIED.filter((s) => s.objects.length).map((s) => s.id),
    );
    expect(found.map(({ state, dependents }) => [state, dependents])).toEqual(
      found.map(() => ["removable", []]),
    );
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

  test.each(["dependencies", "routines", "policies", "function-grants", "comments"])(
    "never removable while the coverage of %s is incomplete",
    (query) => {
      const snapshot = shimmed();
      snapshot.coverage = [{ query, status: "limit-exceeded", rows: 1, detail: null }];
      const states = recogniseShims(set, snapshot).installed.map(({ state }) => state);
      expect(new Set(states)).toEqual(new Set(["in-use"]));
    },
  );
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
      "Installed shims\n  roles  version 1  removable: 0 objects depend on it",
    );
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
