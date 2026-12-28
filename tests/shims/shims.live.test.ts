// Live: needs Docker; run with NIGHTWELL_LIVE=1. Applies and removes the emitted shim scripts in one
// throwaway stock PostgreSQL 17 container. Every object here is the test's own, so messages are
// asserted. The tests share the cluster and run in order.
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { emitShim } from "../../src/shims/emit.ts";
import { loadShims } from "../../src/shims/load.ts";
import { run, startStock, stockImage, type Run } from "../fixture/stock.ts";

const OWN = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const FUNCTIONS = ["auth.uid()", "auth.role()", "auth.email()", "auth.jwt()"];
const CATALOGS = `select 'role ' || rolname from pg_catalog.pg_roles order by 1;
select 'schema ' || nspname from pg_catalog.pg_namespace order by 1;
select 'function ' || oid::pg_catalog.regprocedure::text from pg_catalog.pg_proc order by 1;`;

describe.skipIf(process.env["NIGHTWELL_LIVE"] !== "1")("the shims on stock PostgreSQL", () => {
  const container = `nightwell_shims_${randomBytes(8).toString("hex")}`;
  const set = loadShims();
  const roles = emitShim(set, "roles");
  const helpers = emitShim(set, "auth-helpers");
  let empty = "";

  const psql = (sql: string, user = "postgres"): Promise<Run> =>
    run(
      "docker",
      ["exec", "-i", container, "psql", "-U", user, "-d", "postgres", "-X", "-q", "-At"].concat([
        "-v",
        "ON_ERROR_STOP=1",
        "-f",
        "-",
      ]),
      sql,
    );

  /** Runs SQL that must succeed and returns what it prints. */
  async function done(sql: string, user?: string): Promise<string> {
    const result = await psql(sql, user);
    expect(result.stderr).not.toContain("ERROR");
    expect(result.code).toBe(0);
    return result.stdout.trim();
  }

  /** Runs SQL that must fail and returns the error. */
  async function refused(sql: string, user?: string): Promise<string> {
    const result = await psql(sql, user);
    expect(result.code).not.toBe(0);
    return result.stderr;
  }

  const catalogs = (): Promise<string> => done(CATALOGS);

  /** Every global object and database of the test's own container, as SQL text. */
  async function dump(): Promise<string> {
    const args = ["exec", container, "pg_dumpall", "-U", "postgres", "--no-role-passwords"];
    const result = await run("docker", args);
    expect(result.code).toBe(0);
    // Recent minor versions fence the dump with a random key.
    return result.stdout.replaceAll(/^\\(un)?restrict .*$/gm, "");
  }

  /** What the four helpers return to the login role for user traffic, with these settings. */
  async function helpersSee(settings: Record<string, string>): Promise<string[]> {
    const set = Object.entries(settings).map(
      ([name, value]) => `select set_config('${name}', '${value}', true) \\g /dev/null`,
    );
    const output = await done(
      `begin;
set local role authenticated;
${set.join("\n")}
select coalesce(auth.uid()::text, '-');
select coalesce(auth.role(), '-');
select coalesce(auth.email(), '-');
select coalesce(auth.jwt()::text, '-');
commit;`,
      "nightwell_user_login",
    );
    return output.split("\n");
  }

  /** A transaction under the contract, from the login role for user traffic. */
  const asUser = (claims: string | null): string => `begin;
set local role authenticated;
${claims === null ? "" : `select set_config('request.jwt.claims', '${claims}', true);`}
select 'rows ' || count(*) from public.notes;
commit;`;

  beforeAll(async () => {
    await startStock(container, await stockImage());
    empty = await catalogs();
  }, 600_000);

  afterAll(async () => {
    await run("docker", ["rm", "-f", "-v", container]);
  }, 60_000);

  test("apply refuses, changing nothing, an unmarked role", async () => {
    await done("create role anon;");
    const before = await catalogs();
    expect(await refused(roles.apply)).toContain("not created by shim roles: role anon");
    expect(await catalogs()).toBe(before);
    await done("drop role anon;");
  });

  test("apply refuses, changing nothing, an unmarked schema", async () => {
    await done(roles.apply);
    await done("create schema auth;");
    const before = await catalogs();
    expect(await refused(helpers.apply)).toContain("not created by shim auth-helpers: schema auth");
    expect(await catalogs()).toBe(before);
    await done("drop schema auth;");
  });

  test("apply runs twice and changes nothing the second time", async () => {
    await done(roles.apply);
    await done(helpers.apply);
    const once = await dump();
    expect(once).toContain("nightwell-shim:auth-helpers:1");
    await done(roles.apply);
    await done(helpers.apply);
    expect(await dump()).toBe(once);
  });

  test("every name in the index is what quote_ident gives for its parts", async () => {
    const parts = set.shims.flatMap((shim) =>
      shim.objects.flatMap(({ name }) => name.split(/[.(),]/).filter((part) => part !== "")),
    );
    expect(parts.length).toBeGreaterThan(0);
    const quoted = parts.map((part) => `select pg_catalog.quote_ident('${part}');`).join("\n");
    expect((await done(quoted)).split("\n")).toEqual(parts);
  });

  test("the roles have the stated attributes and memberships, and no other", async () => {
    const names = set.shims
      .flatMap((shim) => shim.objects)
      .filter((object) => object.kind === "role")
      .map((object) => `'${object.name}'`)
      .join(", ");
    expect(
      await done(`select rolname, rolcanlogin, rolinherit, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb
from pg_catalog.pg_roles where rolname in (${names}) order by rolname collate "C";`),
    ).toBe(
      [
        "anon|f|f|f|f|f|f",
        "authenticated|f|f|f|f|f|f",
        "nightwell_service_login|t|f|f|f|f|f",
        "nightwell_shim_owner|f|f|f|f|f|f",
        "nightwell_user_login|t|f|f|f|f|f",
        "service_role|f|f|t|f|f|f",
      ].join("\n"),
    );
    expect(
      await done(`select r.rolname, u.rolname, m.admin_option, m.inherit_option, m.set_option
from pg_catalog.pg_auth_members m
join pg_catalog.pg_roles r on r.oid = m.roleid
join pg_catalog.pg_roles u on u.oid = m.member
where r.rolname in (${names}) or u.rolname in (${names})
order by r.rolname collate "C", u.rolname collate "C";`),
    ).toBe(
      [
        "anon|nightwell_user_login|f|f|t",
        "authenticated|nightwell_user_login|f|f|t",
        "service_role|nightwell_service_login|f|f|t",
      ].join("\n"),
    );
  });

  test("the helpers read the claims document", async () => {
    const nothing = ["-", "-", "-", "-"];
    expect(await helpersSee({})).toEqual(nothing);
    expect(await helpersSee({ "request.jwt.claims": "" })).toEqual(nothing);
    const claims = { sub: OWN, role: "authenticated", email: "own@example.test" };
    const [uid, role, email, jwt] = await helpersSee({
      "request.jwt.claims": JSON.stringify(claims),
    });
    expect([uid, role, email]).toEqual([OWN, "authenticated", "own@example.test"]);
    expect(JSON.parse(jwt ?? "")).toEqual(claims);
    for (const name of FUNCTIONS) {
      const sql = `begin;
set local role authenticated;
select set_config('request.jwt.claims', '{not json', true);
select ${name};
commit;`;
      expect(await refused(sql, "nightwell_user_login")).toContain(
        "invalid input syntax for type json",
      );
    }
  });

  test("a legacy setting wins over the claims document", async () => {
    const claims = { sub: OWN, role: "authenticated", email: "own@example.test" };
    const legacy = { sub: OTHER, role: "legacy_role", email: "legacy@example.test" };
    const [uid, role, email, jwt] = await helpersSee({
      "request.jwt.claims": JSON.stringify(claims),
      "request.jwt.claim.sub": legacy.sub,
      "request.jwt.claim.role": legacy.role,
      "request.jwt.claim.email": legacy.email,
      "request.jwt.claim": JSON.stringify(legacy),
    });
    expect([uid, role, email]).toEqual([legacy.sub, legacy.role, legacy.email]);
    expect(JSON.parse(jwt ?? "")).toEqual(legacy);
  });

  test("apply refuses, changing nothing, an unmarked function", async () => {
    await done("comment on function auth.uid() is null;");
    const definition =
      "select pg_catalog.pg_get_functiondef('auth.uid()'::pg_catalog.regprocedure);";
    const before = await done(definition);
    expect(await refused(helpers.apply)).toContain(
      "not created by shim auth-helpers: function auth.uid()",
    );
    expect(await done(definition)).toBe(before);
    await done("comment on function auth.uid() is 'nightwell-shim:auth-helpers:1';");
  });

  test("the stand-in roles execute the functions and PUBLIC does not", async () => {
    for (const name of FUNCTIONS) {
      expect(
        await done(`select pg_catalog.has_function_privilege('anon', '${name}', 'execute'),
  pg_catalog.has_function_privilege('authenticated', '${name}', 'execute'),
  pg_catalog.has_function_privilege('service_role', '${name}', 'execute'),
  exists (select from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
    where p.oid = '${name}'::pg_catalog.regprocedure and a.grantee = 0),
  (select proacl is null from pg_catalog.pg_proc where oid = '${name}'::pg_catalog.regprocedure);`),
      ).toBe("t|t|t|f|f");
    }
  });

  test("the schemas are usable by the stated roles, and none of them creates there", async () => {
    const standIns = ["anon", "authenticated", "service_role"];
    const all = [...standIns, "nightwell_user_login", "nightwell_service_login"];
    const has = (role: string, schema: string, privilege: string): Promise<string> =>
      done(`select pg_catalog.has_schema_privilege('${role}', '${schema}', '${privilege}');`);
    for (const role of standIns) expect(await has(role, "auth", "usage"), role).toBe("t");
    for (const role of all) {
      expect(await has(role, "nightwell_shim", "usage"), role).toBe("t");
      expect(await has(role, "auth", "create"), role).toBe("f");
      expect(await has(role, "nightwell_shim", "create"), role).toBe("f");
    }
  });

  test("a subject sees its own row under the contract, and only that", async () => {
    await done(`create table public.notes (owner uuid, body text);
insert into public.notes values ('${OWN}', 'x');
alter table public.notes enable row level security;
create policy own_notes on public.notes to authenticated using (owner = auth.uid());
grant select on public.notes to authenticated;`);
    const login = "nightwell_user_login";
    const last = async (claims: string | null) =>
      (await done(asUser(claims), login)).split("\n").at(-1);
    expect(await last(`{"sub":"${OWN}"}`)).toBe("rows 1");
    expect(await last(`{"sub":"${OTHER}"}`)).toBe("rows 0");
    expect(await last(null)).toBe("rows 0");
    expect(await refused(asUser("{not json"), login)).toContain(
      "invalid input syntax for type json",
    );
  });

  test("the login role for user traffic cannot switch to the bypass role", async () => {
    expect(await refused("set role service_role;", "nightwell_user_login")).toContain(
      'permission denied to set role "service_role"',
    );
  });

  test("removal refuses, changing nothing, and names the dependents", async () => {
    await done(`create table public.defaults (owner uuid default auth.uid());
create role member_role;
grant authenticated to member_role;
create function auth.mine() returns int language sql as 'select 1';
create table public.owned (id int);
alter table public.owned owner to anon;`);
    const before = await catalogs();
    const fromHelpers = await refused(helpers.remove);
    expect(fromHelpers).toContain("refused, nothing was changed");
    expect(fromHelpers).toContain("policy own_notes on table notes depends on function auth.uid()");
    expect(fromHelpers).toContain(
      "default value for column owner of table defaults depends on function auth.uid()",
    );
    expect(fromHelpers).toContain("function auth.mine() depends on schema auth");
    const fromRoles = await refused(roles.remove);
    expect(fromRoles).toContain("membership of role member_role depends on role authenticated");
    expect(fromRoles).toContain("table owned depends on role anon");
    expect(fromRoles).toContain("policy own_notes on table notes depends on role authenticated");
    expect(await catalogs()).toBe(before);
  });

  test("removal leaves no role, schema or function behind", async () => {
    await done(`drop table public.notes, public.defaults, public.owned;
drop function auth.mine();
drop role member_role;`);
    await done(helpers.remove);
    await done(roles.remove);
    expect(await catalogs()).toBe(empty);
  });

  test("removal refuses, changing nothing, an unmarked function", async () => {
    await done(roles.apply);
    await done(helpers.apply);
    await done("comment on function auth.jwt() is null;");
    const before = await dump();
    expect(await refused(helpers.remove)).toContain(
      "function auth.jwt() was not created by shim auth-helpers",
    );
    expect(await dump()).toBe(before);
    await done("comment on function auth.jwt() is 'nightwell-shim:auth-helpers:1';");
  });

  test("removal refuses a membership of the running superuser, whose name needs quoting", async () => {
    await done('create role "Admin-X" superuser login;');
    await done('grant anon to "Admin-X";');
    const before = await catalogs();
    expect(await refused(roles.remove, "Admin-X")).toContain(
      'membership of role "Admin-X" depends on role anon',
    );
    expect(await catalogs()).toBe(before);
    await done('revoke anon from "Admin-X";');
  });

  test("removal works for a superuser whose name needs quoting", async () => {
    await done(helpers.remove, "Admin-X");
    await done(roles.remove, "Admin-X");
    await done('drop role "Admin-X";');
    expect(await catalogs()).toBe(empty);
  });

  test("removal refuses while a stand-in table holds a row", async () => {
    // No shipped shim creates a table yet, so a shim of the test's own does, with the shipped guard.
    const directory = mkdtempSync(join(tmpdir(), "nightwell-shims-"));
    try {
      cpSync("data/shims", directory, { recursive: true });
      writeFileSync(
        join(directory, "index.yaml"),
        `schema_version: 1
shims:
  - id: rows
    version: 1
    title: A stand-in table
    stage: before-schema
    requires: []
    variant_of: null
    answers: []
    objects: [{ kind: table, name: public.stand_in }]
`,
      );
      writeFileSync(
        join(directory, "rows.sql"),
        "-- A stand-in table.\ncreate table if not exists public.stand_in (id int primary key);\n",
      );
      const rows = emitShim(loadShims(directory), "rows");
      await done(rows.apply);
      await done("insert into public.stand_in values (1);");
      expect(await refused(rows.remove)).toContain("table public.stand_in holds rows");
      expect(await done("select count(*) from public.stand_in;")).toBe("1");
      await done("delete from public.stand_in;");
      await done(rows.remove);
      expect(await catalogs()).toBe(empty);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([
    [
      "the running superuser's own, with the admin option",
      'grant anon to "Admin-X" with admin option;',
      'revoke anon from "Admin-X";',
      'membership of role "Admin-X" depends on role anon',
    ],
    [
      "one a shim role holds in another role",
      'grant "Other-Role" to anon;',
      'revoke "Other-Role" from anon;',
      'membership in role "Other-Role" depends on role anon',
    ],
  ])("removal refuses a membership: %s", async (_, grant, revoke, named) => {
    await done('create role "Admin-X" superuser login; create role "Other-Role";');
    await done(roles.apply);
    await done(grant);
    const before = await dump();
    expect(await refused(roles.remove, "Admin-X")).toContain(named);
    expect(await dump()).toBe(before);
    await done(revoke);
    await done(roles.remove, "Admin-X");
    await done('drop role "Admin-X", "Other-Role";');
    expect(await catalogs()).toBe(empty);
  });
});
