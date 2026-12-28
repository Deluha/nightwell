// Live: needs Docker; run with NIGHTWELL_LIVE=1. Applies and removes the emitted shim scripts in one
// throwaway stock PostgreSQL 17 container. Every object here is the test's own, so messages are
// asserted. The tests share the cluster and run in order.
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { emitShim, type ShimInputs } from "../../src/shims/emit.ts";
import { loadShims } from "../../src/shims/load.ts";
import { quoteIdentifier } from "../../src/shims/sql.ts";
import { run, startStock, stockImage, type Run } from "../fixture/stock.ts";

const OWN = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const FUNCTIONS = ["auth.uid()", "auth.role()", "auth.email()", "auth.jwt()"];
const CATALOGS = `select 'role ' || rolname from pg_catalog.pg_roles order by 1;
select 'schema ' || nspname from pg_catalog.pg_namespace order by 1;
select 'function ' || oid::pg_catalog.regprocedure::text from pg_catalog.pg_proc order by 1;`;

const LIVE = process.env["NIGHTWELL_LIVE"] === "1";
// A case takes some seconds, and longer under load.
const TIMEOUT = { timeout: 60_000 };

describe.skipIf(!LIVE)("the shims on stock PostgreSQL", TIMEOUT, () => {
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

  const shim = (id: string, inputs?: ShimInputs) => emitShim(set, id, inputs);
  const users = (userColumns: ShimInputs["userColumns"], userKeys: string[][] = []) =>
    shim("auth-users", { userColumns, userKeys, policyTables: [] });
  const policies = (...policyTables: ShimInputs["policyTables"]) =>
    shim("no-bypass-policies", { userColumns: [], userKeys: [], policyTables });
  const EMAIL = [{ name: "email", type: "character varying(255)" }];
  const LOGIN = "nightwell_user_login";

  async function installed(...ids: string[]): Promise<void> {
    for (const id of ids)
      await done(shim(id, { userColumns: EMAIL, userKeys: [], policyTables: [] }).apply);
  }

  async function removed(...ids: string[]): Promise<void> {
    for (const id of ids) await done(shim(id).remove);
  }

  const BEFORE = ["roles", "auth-helpers", "extensions-schema", "auth-users", "self-check"];

  test("each script applies, applies again and removes cleanly", async () => {
    await installed(...BEFORE);
    const once = await dump();
    await installed("roles", "auth-helpers", "extensions-schema", "self-check");
    expect(await refused(users(EMAIL).apply)).toContain(
      "refused, nothing was changed: auth.users exists; run its removal script first",
    );
    expect(await dump()).toBe(once);
    await removed(...BEFORE.toReversed());
    expect(await catalogs()).toBe(empty);
  });

  test("the variant and its policies: the service role sees rows only with them", async () => {
    await installed("roles-no-bypass", "auth-helpers");
    await installed("roles-no-bypass");
    await done(`create table public.notes (body text);
insert into public.notes values ('x');
alter table public.notes enable row level security;
grant select on public.notes to service_role;`);
    expect(
      await done("select rolbypassrls from pg_catalog.pg_roles where rolname = 'service_role';"),
    ).toBe("f");
    const count = () =>
      done("set role service_role; select count(*) from public.notes;", "nightwell_service_login");
    expect(await count()).toBe("0");
    const np = policies({ schema: "public", name: "notes" });
    await done(np.apply);
    const once = await dump();
    expect(once).toContain("nightwell-shim:no-bypass-policies:1");
    await done(np.apply);
    expect(await dump()).toBe(once);
    expect(await count()).toBe("1");
    expect(await refused(shim("roles-no-bypass").remove)).toContain(
      "policy nightwell_service_role on table notes depends on role service_role",
    );
    expect(await dump()).toBe(once);
    await done(np.remove);
    expect(await count()).toBe("0");
    await done("drop table public.notes;");
    await removed("auth-helpers", "roles-no-bypass");
    expect(await catalogs()).toBe(empty);
  });

  test("an unmarked policy of the same name refuses both scripts", async () => {
    await installed("roles-no-bypass");
    await done(`create table public.notes (body text);
create table public.other (body text);
create policy nightwell_service_role on public.other to service_role using (true);`);
    const np = policies({ schema: "public", name: "notes" });
    const before = await dump();
    for (const script of [np.apply, np.remove]) {
      expect(await refused(script)).toContain(
        "not created by shim no-bypass-policies: policy nightwell_service_role on table other",
      );
    }
    expect(await dump()).toBe(before);
    await done("drop table public.notes, public.other;");
    await removed("roles-no-bypass");
    expect(await catalogs()).toBe(empty);
  });

  test("hostile names reach the database as they are", async () => {
    const names = [
      'a"b',
      "x@id@",
      "@objects@",
      "two\nlines",
      "a--b",
      "$nightwell$",
      ":'x'",
      "it's a \\ back",
      "$nightwell_table$$nightwell_table_1$",
      'q"$nightwell_table$;\ndrop table t;--',
    ];
    const hex = (all: string[]) =>
      all
        .toSorted()
        .map((name) => Buffer.from(name, "utf8").toString("hex"))
        .join("\n");
    const id = (name: string) => quoteIdentifier(name, "test");
    await installed("roles-no-bypass", "auth-helpers");
    await done(users(names.map((name) => ({ name, type: "text" }))).apply);
    expect(
      await done(`select encode(convert_to(attname, 'UTF8'), 'hex') from pg_catalog.pg_attribute
where attrelid = 'auth.users'::regclass and attnum > 0 and attname <> 'id' order by attname collate "C";`),
    ).toBe(hex(names));
    const tables = names.map((name) => ({ schema: name, name }));
    await done(
      names
        .map((name) => `create schema ${id(name)}; create table ${id(name)}.${id(name)} (a int);`)
        .join("\n"),
    );
    await done(policies(...tables).apply);
    expect(
      await done(`select encode(convert_to(c.relname, 'UTF8'), 'hex') from pg_catalog.pg_policy p
join pg_catalog.pg_class c on c.oid = p.polrelid order by c.relname collate "C";`),
    ).toBe(hex(names));
    await done(policies(...tables).remove);
    await done(names.map((name) => `drop schema ${id(name)} cascade;`).join("\n"));
    await removed("auth-users", "auth-helpers", "roles-no-bypass");
    expect(await catalogs()).toBe(empty);
  });

  test("every listed type makes a column of that type", async () => {
    const printed = [
      "bigint",
      "bit",
      "bit varying",
      "boolean",
      "bytea",
      "character",
      "character varying",
      "cidr",
      "date",
      "double precision",
      "inet",
      "integer",
      "interval",
      "json",
      "jsonb",
      "macaddr",
      "macaddr8",
      "money",
      "name",
      "numeric",
      "oid",
      "real",
      "smallint",
      "text",
      "time without time zone",
      "time with time zone",
      "timestamp without time zone",
      "timestamp with time zone",
      "uuid",
      "xml",
    ].flatMap((type) => [type, `${type}[]`]);
    await installed("roles", "auth-helpers");
    const columns = printed.map((type, at) => ({ name: `c${String(at).padStart(2, "0")}`, type }));
    const emitted = users(columns);
    expect(emitted.omitted).toEqual({ columns: [], keys: [] });
    await done(emitted.apply);
    // Without a length, format_type prints these two by their catalog names.
    const bare: Record<string, string> = { bit: '"bit"', character: "bpchar" };
    expect(
      await done(`select pg_catalog.format_type(atttypid, atttypmod) from pg_catalog.pg_attribute
where attrelid = 'auth.users'::regclass and attnum > 1 order by attnum;`),
    ).toBe(
      printed
        .map((type) => type.replace(/^(bit|character)(?=$|\[)/, (one) => bare[one] ?? one))
        .join("\n"),
    );
    await removed("auth-users", "auth-helpers", "roles");
    expect(await catalogs()).toBe(empty);
  });

  test.each([
    [
      "extensions-schema",
      "create schema extensions;",
      "drop schema extensions;",
      "schema extensions",
    ],
    [
      "auth-users",
      "create table auth.users (id int);",
      "drop table auth.users;",
      "table auth.users",
    ],
    [
      "self-check",
      "create function nightwell_shim.self_check(bool) returns int language sql as 'select 1';",
      "drop function nightwell_shim.self_check(bool);",
      "function nightwell_shim.self_check(pg_catalog.bool)",
    ],
  ])("%s refuses an unmarked object, in both scripts", async (id, create, drop, named) => {
    await installed("roles", "auth-helpers");
    await done(create);
    const scripts = shim(id);
    const before = await dump();
    expect(await refused(scripts.apply)).toContain(`not created by shim ${id}: ${named}`);
    expect(await refused(scripts.remove)).toContain(`${named} was not created by shim ${id}`);
    expect(await dump()).toBe(before);
    await done(drop);
    await removed("auth-helpers", "roles");
    expect(await catalogs()).toBe(empty);
  });

  test("removal refuses a foreign key to the user table, a user and an extension", async () => {
    await installed("roles", "auth-helpers", "extensions-schema", "auth-users");
    await done(`create table public.profiles (owner uuid references auth.users (id));
create extension pgcrypto with schema extensions;`);
    let before = await dump();
    expect(await refused(users([]).remove)).toContain(
      "constraint profiles_owner_fkey on table profiles depends on table auth.users",
    );
    expect(await refused(shim("extensions-schema").remove)).toContain(
      "extension pgcrypto depends on schema extensions",
    );
    expect(await dump()).toBe(before);
    await done("drop table public.profiles; drop extension pgcrypto;");
    await done(`insert into auth.users (id) values ('${OWN}');`);
    before = await dump();
    expect(await refused(users([]).remove)).toContain("table auth.users holds rows");
    expect(await dump()).toBe(before);
    await done("delete from auth.users;");
    await removed("auth-users", "extensions-schema", "auth-helpers", "roles");
    expect(await catalogs()).toBe(empty);
  });

  test("foreign keys to id, another column and two columns apply on the user table", async () => {
    await installed("roles", "auth-helpers");
    const columns = [
      { name: "email", type: "character varying(255)" },
      { name: "tenant", type: "integer" },
      { name: "handle", type: "text" },
      { name: "mood", type: "public.mood" },
    ];
    const emitted = users(columns, [["id"], ["email"], ["tenant", "handle"], ["mood"]]);
    expect(emitted.omitted).toEqual({ columns: ["mood"], keys: [["mood"]] });
    await done(emitted.apply);
    expect(
      await done(
        "select relrowsecurity from pg_catalog.pg_class where oid = 'auth.users'::regclass;",
      ),
    ).toBe("t");
    await done(`create table public.by_id (owner uuid references auth.users (id));
create table public.by_email (email varchar(255) references auth.users (email));
create table public.by_pair (tenant int, handle text,
  foreign key (tenant, handle) references auth.users (tenant, handle));`);
    expect(await refused("set role anon; select count(*) from auth.users;")).toContain(
      "permission denied for table users",
    );
    const before = await dump();
    const refusal = await refused(emitted.remove);
    for (const table of ["by_id", "by_email", "by_pair"]) {
      expect(refusal).toContain(`on table ${table} depends on table auth.users`);
    }
    expect(await dump()).toBe(before);
    await done("drop table public.by_id, public.by_email, public.by_pair;");
    await done(emitted.remove);
    await removed("auth-helpers", "roles");
    expect(await catalogs()).toBe(empty);
  });

  test("removal refuses a unique constraint added to the user table", async () => {
    await installed("roles", "auth-helpers");
    const emitted = users(EMAIL, [["email"]]);
    await done(emitted.apply);
    await done("alter table auth.users add constraint mine unique (email);");
    const before = await dump();
    expect(await refused(emitted.remove)).toContain(
      "constraint mine on table auth.users depends on table auth.users",
    );
    expect(await dump()).toBe(before);
    await done("alter table auth.users drop constraint mine;");
    await done(emitted.remove);
    await removed("auth-helpers", "roles");
    expect(await catalogs()).toBe(empty);
  });

  const selfCheck = (claimsSet: boolean) =>
    `select problem || '|' || detail from nightwell_shim.self_check(${claimsSet}) order by 1;`;
  const claim = (claims: string) =>
    `select set_config('request.jwt.claims', '${claims}', true) \\g /dev/null`;
  const lines = async (sql: string, user?: string) =>
    (await done(sql, user)).split("\n").filter((line) => line !== "");
  /** The contract, with the check at the start and after the claims. */
  const under = (claims: string | null, role = "authenticated") => `begin;
${selfCheck(false)}
set local role ${role};
${claims === null ? "" : claim(claims)}
${selfCheck(true)}
commit;`;
  const contract = under('{"role":"authenticated"}');
  const SERVICE = "nightwell_service_login";
  const serviceContract = under('{"role":"service_role"}', "service_role");
  const SWITCHES = "the login role can switch to a role that bypasses row security|service_role";

  test("under roles, a correct service session is told that it bypasses row security", async () => {
    await installed("roles", "auth-helpers", "self-check");
    const at = (claimsSet: boolean) => `begin;
${claimsSet ? `set local role service_role;\n${claim('{"role":"service_role"}')}` : ""}
${selfCheck(claimsSet)}
commit;`;
    expect(await lines(at(false), SERVICE)).toEqual([SWITCHES]);
    expect(await lines(at(true), SERVICE)).toEqual([
      "the current role bypasses row security|service_role",
      SWITCHES,
    ]);
    await removed("self-check", "auth-helpers", "roles");
    expect(await catalogs()).toBe(empty);
  });

  test("under roles-no-bypass, correct sessions get no row", async () => {
    await installed("roles-no-bypass", "auth-helpers", "self-check");
    expect(await lines(contract, LOGIN)).toEqual([]);
    expect(await lines(serviceContract, SERVICE)).toEqual([]);
    await removed("self-check", "auth-helpers", "roles-no-bypass");
    expect(await catalogs()).toBe(empty);
  });

  describe("the self-check", () => {
    const owns =
      "the current or login role owns this table, so its policies are not enforced for it|public.t";
    const altered = (name: string) => `a shim function is missing or was altered|auth.${name}()`;

    beforeAll(async () => {
      await installed("roles", "auth-helpers", "self-check");
      await done(`create table public.t (u uuid);
alter table public.t enable row level security;
create policy p on public.t to authenticated using (u = auth.uid());`);
    }, 60_000);

    afterAll(async () => {
      await done("drop table public.t;");
      await removed("self-check", "auth-helpers", "roles");
      expect(await catalogs()).toBe(empty);
    }, 60_000);

    test("reports nothing under the contract", async () => {
      expect(await lines(contract, LOGIN)).toEqual([]);
    });

    test.each([
      [
        "body",
        `create or replace function auth.uid() returns uuid language sql stable security invoker
  set search_path = '' as 'select null::uuid';`,
        "uid",
      ],
      ["owner", "alter function auth.uid() owner to postgres;", "uid"],
      ["security definer", "alter function auth.role() security definer;", "role"],
      ["volatility", "alter function auth.email() volatile;", "email"],
      ["settings", "alter function auth.jwt() set search_path = 'public';", "jwt"],
      ["marker", "comment on function auth.jwt() is null;", "jwt"],
      ["missing function", "drop function auth.email();", "email"],
    ])("reports a helper with an altered %s", async (_, alter, name) => {
      await done(alter);
      // Both calls of the contract report it.
      expect(await lines(contract, LOGIN)).toEqual([altered(name), altered(name)]);
      // Applying the shim again restores a function, once it carries its marker.
      await done("comment on function auth.jwt() is 'nightwell-shim:auth-helpers:1';");
      await installed("auth-helpers");
      expect(await lines(contract, LOGIN)).toEqual([]);
    });

    test.each([
      ["row security not forced", "alter table public.t owner to nightwell_user_login;"],
      [
        "row security off",
        `alter table public.t owner to nightwell_user_login, force row level security,
  disable row level security;`,
      ],
    ])("reports a table of the login role with %s", async (_, alter) => {
      await done(alter);
      expect(await lines(contract, LOGIN)).toEqual([owns, owns]);
      await done("alter table public.t enable row level security, force row level security;");
      expect(await lines(contract, LOGIN)).toEqual([]);
      await done("alter table public.t no force row level security, owner to postgres;");
    });

    test("reports a table of the role switched to", async () => {
      await done("alter table public.t owner to authenticated;");
      // The login role does not inherit it, so only the call after the switch reports it.
      expect(await lines(contract, LOGIN)).toEqual([owns]);
      await done("alter table public.t owner to postgres;");
    });

    test("reports a superuser", async () => {
      expect(await lines(selfCheck(false))).toEqual(
        expect.arrayContaining([
          "the current role bypasses row security|postgres",
          "the login role can switch to a role that bypasses row security|postgres",
        ]),
      );
    });

    test("reports a current role that only has BYPASSRLS", async () => {
      await done(`create role bypass_only nologin bypassrls;
grant usage on schema nightwell_shim to bypass_only;
grant execute on function nightwell_shim.self_check(bool) to bypass_only;`);
      expect(await lines(`set role bypass_only;\n${selfCheck(false)}`)).toContain(
        "the current role bypasses row security|bypass_only",
      );
      await done("drop owned by bypass_only; drop role bypass_only;");
    });

    test.each([
      ["auth", "anon"],
      ["nightwell_shim", "anon"],
      ["nightwell_shim", "nightwell_user_login"],
    ])("reports create rights on schema %s for %s", async (schema, role) => {
      await done(`grant create on schema ${schema} to ${role};`);
      expect(await lines(contract, LOGIN)).toEqual(
        Array(2).fill(
          `a stand-in or login role can create objects in a shim schema|${role} in ${schema}`,
        ),
      );
      await done(`revoke create on schema ${schema} from ${role};`);
    });

    test.each([
      "request.jwt.claim",
      "request.jwt.claim.sub",
      "request.jwt.claim.role",
      "request.jwt.claim.email",
    ])("reports the legacy setting %s", async (name) => {
      expect(await lines(`set ${name} = 'x';\n${selfCheck(false)}`, LOGIN)).toEqual([
        `claims are set through a legacy setting|${name}`,
      ]);
    });

    test("reports claims set at session level", async () => {
      const session = `set request.jwt.claims = '{"role":"authenticated"}';\n${selfCheck(false)}`;
      expect(await lines(session, LOGIN)).toEqual([
        "claims are set at session level|request.jwt.claims",
      ]);
    });

    const forged = "the role claim is not the current role|authenticated";
    test.each<[string, string | null, string]>([
      ["a forged role claim", '{"role":"service_role"}', forged],
      ["claims that are not JSON", "{oops", "the claims are not valid JSON|request.jwt.claims"],
      ["claims that are an array", '["authenticated"]', forged],
      ["claims that are a string", '"authenticated"', forged],
      ["claims that are a number", "1", forged],
      ["no claims", null, "no claims are set|request.jwt.claims"],
    ])("reports %s", async (_, claims, row) => {
      expect(await lines(under(claims), LOGIN)).toEqual([row]);
    });
  });

  test("a missing table is warned about and stays closed, and the others get their policies", async () => {
    await installed("roles-no-bypass");
    const gone = 'not "here" $nightwell_table$';
    const secured = (name: string): string =>
      `create table public.${quoteIdentifier(name, "test")} (body text);
insert into public.${quoteIdentifier(name, "test")} values ('x');
alter table public.${quoteIdentifier(name, "test")} enable row level security;
grant select on public.${quoteIdentifier(name, "test")} to service_role;`;
    const count = (name: string) =>
      done(
        `set role service_role; select count(*) from public.${quoteIdentifier(name, "test")};`,
        SERVICE,
      );
    await done(secured("notes"));
    await done(secured("shelves"));
    const np = policies(...["notes", gone, "shelves"].map((name) => ({ schema: "public", name })), {
      schema: "no such schema",
      name: "t",
    });
    const first = await psql(np.apply);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stderr).toContain(
      `WARNING:  shim no-bypass-policies: table "public".${quoteIdentifier(gone, "test")} does not exist`,
    );
    expect(first.stderr).toContain('table "no such schema"."t" does not exist');
    expect(await count("notes")).toBe("1");
    expect(await count("shelves")).toBe("1");

    await done(secured(gone));
    expect(await count(gone)).toBe("0");
    await done(np.apply);
    expect(await count(gone)).toBe("1");

    // A relation of the name that takes no policy fails the script, and nothing changes.
    await done(`drop table public.${quoteIdentifier(gone, "test")};
create view public.${quoteIdentifier(gone, "test")} as select body from public.notes;`);
    const before = await dump();
    expect(await refused(np.apply)).toContain("is not a table");
    expect(await dump()).toBe(before);

    await done(np.remove);
    await done(`drop view public.${quoteIdentifier(gone, "test")};
drop table public.notes, public.shelves;`);
    await removed("roles-no-bypass");
    expect(await catalogs()).toBe(empty);
  });

  test("the service role writes through the policies", async () => {
    await installed("roles-no-bypass");
    await done(`create table public.notes (body text);
alter table public.notes enable row level security;
grant select, insert, update, delete on public.notes to service_role;`);
    const np = policies({ schema: "public", name: "notes" });
    const write = `set role service_role;
insert into public.notes values ('a'), ('b');
update public.notes set body = 'c' where body = 'a';
delete from public.notes where body = 'b';
select string_agg(body, ',') from public.notes;`;
    expect(await refused(write, SERVICE)).toContain("new row violates row-level security policy");
    await done(np.apply);
    expect(await done(write, SERVICE)).toBe("c");
    await done(np.remove);
    await done("drop table public.notes;");
    await removed("roles-no-bypass");
    expect(await catalogs()).toBe(empty);
  });
});
