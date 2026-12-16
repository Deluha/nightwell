import { readdirSync, readFileSync } from "node:fs";
import { loadModule, parseSync } from "libpg-query";
import { beforeAll, describe, expect, test } from "vitest";
import { checkAllowList, checkQuery } from "../../scripts/checkers/queries.ts";
import type { AllowList, DenyList } from "../../src/collect/queries.ts";

const DIR = "queries";
const allow = JSON.parse(readFileSync(`${DIR}/allow-list.json`, "utf8")) as AllowList;
const deny = JSON.parse(readFileSync(`${DIR}/deny-list.json`, "utf8")) as DenyList;
const files = readdirSync(DIR).filter((file) => file.endsWith(".sql"));

beforeAll(async () => {
  await loadModule();
});

const HEADER = [
  "-- query: t",
  "-- purpose: a test",
  "-- min-server-version: 150000",
  "-- page: keyset",
  "-- deparse: false",
];
const PAGE =
  "select c.oid::pg_catalog.int8 as page_key, c.relname as name from (" +
  "select c0.oid, c0.relname from pg_catalog.pg_class c0 " +
  "where c0.oid > $1::pg_catalog.oid order by c0.oid limit $2::pg_catalog.int4) c";
const GOOD = `${PAGE} order by page_key`;

/** A query file with a header (lines replaceable) and a statement. */
const file = (statement: string, header: string[] = HEADER) =>
  `${header.join("\n")}\n\n${statement}\n`;
const problems = (text: string, lists: { allow?: AllowList; deny?: DenyList } = {}): string[] =>
  checkQuery("queries/t.sql", text, parseSync(text), lists.allow ?? allow, lists.deny ?? deny).map(
    (problem) => problem.message,
  );
const check = (statement: string, header?: string[]) =>
  problems(file(statement, header)).join("\n");
const single = (statement: string) =>
  check(statement, [...HEADER.slice(0, 3), "-- page: single", "-- deparse: false"]);

describe("the committed queries", () => {
  test("the directory holds the queries and the two lists", () => {
    expect(readdirSync(DIR).filter((name) => !name.endsWith(".sql"))).toEqual([
      "allow-list.json",
      "deny-list.json",
    ]);
    expect(files.length).toBeGreaterThan(20);
  });

  test("the allow-list holds no class or wildcard entry", () => {
    expect(checkAllowList(allow)).toEqual([]);
  });

  test.each(files)("%s passes the checker", (name) => {
    const text = readFileSync(`${DIR}/${name}`, "utf8");
    expect(checkQuery(`${DIR}/${name}`, text, parseSync(text), allow, deny)).toEqual([]);
  });
});

describe("the checker", () => {
  test("accepts a keyset query", () => {
    expect(check(GOOD)).toBe("");
  });

  test("accepts a single query with no parameter", () => {
    expect(
      single("select pg_catalog.current_setting('server_version_num')::pg_catalog.int4 as v"),
    ).toBe("");
  });

  test.each([
    ["a write", "delete from pg_catalog.pg_class c"],
    ["two statements", `${GOOD}; ${GOOD}`],
  ])("requires exactly one SELECT: %s", (_name, sql) => {
    expect(check(sql)).toMatch(/exactly one SELECT/);
  });

  test("rejects a data-modifying part", () => {
    expect(
      check(`with w as (insert into pg_catalog.pg_class default values returning 1) ${GOOD}`),
    ).toMatch(/forbidden construct \(InsertStmt\)/);
  });

  test("rejects a locking clause and INTO", () => {
    expect(check(`${GOOD} for update`)).toMatch(/locking clause/);
    expect(check(GOOD.replace("c.relname as name", "c.relname into t"))).toMatch(/INTO/);
  });

  test("rejects a sampling method", () => {
    expect(
      check(
        GOOD.replace("pg_catalog.pg_class c0", "pg_catalog.pg_class c0 tablesample system (1)"),
      ),
    ).toMatch(/forbidden construct \(RangeTableSample\)/);
  });

  test("rejects an unqualified relation", () => {
    expect(check(GOOD.replace("pg_catalog.pg_class c0", "pg_class c0"))).toMatch(
      /'pg_class', which is not schema-qualified/,
    );
  });

  test("rejects a relation that is not on the list", () => {
    expect(check(GOOD.replace("pg_catalog.pg_class c0", "pg_catalog.pg_am c0"))).toMatch(
      /'pg_catalog.pg_am', which is not on the relation list/,
    );
    expect(check(GOOD.replace("pg_catalog.pg_class c0", "information_schema.tables c0"))).toMatch(
      /not on the relation list/,
    );
  });

  test("current_user passes only while the allow-list names it", () => {
    const text = file(GOOD.replace("c.relname as name", "current_user as name"));
    expect(problems(text)).toEqual([]);
    expect(problems(text, { allow: { ...allow, value_functions: [] } }).join()).toMatch(
      /SVFOP_CURRENT_USER/,
    );
  });

  test("a value function the checker does not know is flagged", () => {
    expect(
      checkAllowList({ ...allow, value_functions: ["current_user", "session_user"] }).map(
        (problem) => problem.message,
      ),
    ).toEqual(["value function 'session_user' is not one the checker knows"]);
  });

  test("the connecting-role query is committed and passes", () => {
    const name = `${DIR}/connecting-role.sql`;
    const text = readFileSync(name, "utf8");
    expect(checkQuery(name, text, parseSync(text), allow, deny)).toEqual([]);
    expect(text).not.toMatch(/rolname as|current_user as/);
  });

  test("the deny-list wins over an allow-list entry", () => {
    const listed: AllowList = {
      ...allow,
      relations: { ...allow.relations, "pg_catalog.pg_authid": ["oid", "relname"] },
    };
    const text = file(GOOD.replace("pg_catalog.pg_class c0", "pg_catalog.pg_authid c0"));
    expect(problems(text, { allow: listed }).join()).toMatch(
      /pg_authid', which is on the deny-list/,
    );
    const globbed = file(GOOD.replace("pg_catalog.pg_class c0", "pg_catalog.pg_stat_activity c0"));
    expect(
      problems(globbed, {
        allow: { ...listed, relations: { "pg_catalog.pg_stat_activity": ["oid", "relname"] } },
      }).join(),
    ).toMatch(/deny-list/);
  });

  test("rejects a column that is not on the relation's list", () => {
    expect(check(GOOD.replace("where c0.oid", "where c0.relhasindex and c0.oid"))).toMatch(
      /column 'relhasindex' of 'pg_catalog.pg_class'/,
    );
    expect(
      check(GOOD.replace("select c0.oid, c0.relname", "select c0.oid, c0.relhasindex")),
    ).toMatch(/column 'relhasindex' of 'pg_catalog.pg_class'/);
  });

  test("rejects a bare column name and an undeclared alias", () => {
    expect(check(GOOD.replace("where c0.oid >", "where oid >"))).toMatch(
      /column 'oid' must be written alias.column/,
    );
    expect(check(GOOD.replace("where c0.oid >", "where z.oid >"))).toMatch(
      /alias the statement does not declare/,
    );
  });

  test("a one-part reference names an output only as a bare ORDER BY item", () => {
    const UO = (rest: string, tail = "") =>
      `select um.srvname as umoptions, ${rest} from pg_catalog.pg_user_mappings um ${tail}`;
    const message = /column 'umoptions' must be written alias.column/;
    expect(single(UO("umoptions as x"))).toMatch(message);
    expect(single(UO("um.usename as x", "where umoptions is not null"))).toMatch(message);
    expect(single(UO("um.usename as x", "order by umoptions || ''"))).toMatch(message);
    expect(single(UO("um.usename as x", "order by umoptions"))).toBe("");
  });

  test("a one-part reference is accepted only in the top-level ORDER BY, on a top-level output", () => {
    const message = /column '(secret|umoptions)' must be written alias.column/;
    const UM = "pg_catalog.pg_user_mappings";
    const vault = `select s.id as secret, (select s2.name as n from vault.secrets s2 order by secret limit 1) as x from vault.secrets s order by s.id`;
    const header = [...HEADER.slice(0, 3), "-- page: single", "-- deparse: false"];
    expect(check(vault, [...header, "-- requires: vault.secrets (id, name)"])).toMatch(message);
    const cases = [
      `select um.srvname as umoptions, (select um2.srvname as s from ${UM} um2 order by umoptions limit 1) as x from ${UM} um`,
      `select q.s as umoptions from (select um2.srvname as s from ${UM} um2 order by umoptions limit 1) q order by q.s`,
      `select xmlelement(name e, xmlattributes(um.srvname as umoptions)) as x from ${UM} um order by umoptions`,
      `select um.srvname as a from ${UM} um where exists (select um2.srvname as umoptions from ${UM} um2 order by umoptions)`,
    ];
    for (const statement of cases) expect(single(statement)).toMatch(message);
    const top = `select um.srvname as umoptions from ${UM} um`;
    expect(single(`${top} order by umoptions`)).toBe("");
    expect(
      single(`${top} union all select um2.srvname as b from ${UM} um2 order by umoptions`),
    ).toBe("");
  });

  test("a column read through a subquery or function alias must be one of its outputs", () => {
    const UM = "pg_catalog.pg_user_mappings";
    const sub = (column: string) =>
      `select q.s as a, ${column} as b from (select um.srvname as s from ${UM} um) q`;
    const message = /is not an output of 'q'/;
    for (const column of ["q.length", "q.row_to_json", "q.evil"]) {
      expect(single(sub(column))).toMatch(message);
    }
    expect(single(sub("q.s"))).toBe("");
    const listed = `select u.n as a from ${UM} um cross join pg_catalog.unnest(array[um.srvname]) as u(n)`;
    expect(single(listed)).toBe("");
    expect(single(listed.replace("u.n as a", "u.m as a"))).toMatch(/is not an output of 'u'/);
    const own = "select u.unnest as a from pg_catalog.unnest(array[1]) u";
    const rejected = [
      own,
      own.replace("u.unnest", "u.evil"),
      "select s.current_setting as a from pg_catalog.current_setting('server_version_num') s",
      own.replace("unnest(array[1]) u", "unnest(array[1]) with ordinality u"),
      own.replace("pg_catalog.unnest(array[1]) u", "rows from (pg_catalog.unnest(array[1])) u"),
      "select v.pg_get_viewdef as a from pg_catalog.pg_class c cross join lateral pg_catalog.pg_get_viewdef(c.oid) v",
    ];
    for (const query of rejected) {
      expect(single(query)).toMatch(/is not an output of '[a-z]+'/);
    }
  });

  test("rejects a join alias and a join USING alias", () => {
    const J = (join: string) => `select 'a' as j, j as x from (pg_catalog.pg_class c ${join}) j`;
    expect(single(J("join pg_catalog.pg_namespace n on n.oid = c.relnamespace"))).toMatch(
      /a join alias is not allowed/,
    );
    expect(
      single(
        "select 'a' as j, 'b' as x from pg_catalog.pg_class c join pg_catalog.pg_namespace n using (oid) as j",
      ),
    ).toMatch(/a join alias is not allowed/);
  });

  test("rejects * in any form", () => {
    expect(check(GOOD.replace("select c0.oid, c0.relname", "select *"))).toMatch(/uses '\*'/);
    expect(check(GOOD.replace("select c0.oid, c0.relname", "select c0.*"))).toMatch(/uses '\*'/);
  });

  test("requires an alias, once each", () => {
    expect(check(GOOD.replace("pg_catalog.pg_class c0", "pg_catalog.pg_class"))).toMatch(
      /has no alias/,
    );
    expect(check(GOOD.replace("pg_catalog.pg_class c0", "pg_catalog.pg_class c"))).toMatch(
      /alias 'c' is used more than once/,
    );
  });

  test("rejects a function that is not schema-qualified", () => {
    expect(check(GOOD.replace("c.relname as name", "lower(c.relname) as name"))).toMatch(
      /not schema-qualified with pg_catalog/,
    );
  });

  test("rejects a function that is not on the list, with the wrong arity, or denied", () => {
    expect(check(GOOD.replace("c.relname as name", "pg_catalog.lower(c.relname) as name"))).toMatch(
      /'pg_catalog.lower', which is not on the function list/,
    );
    expect(
      check(GOOD.replace("c.relname as name", "pg_catalog.length(c.relname, 1) as name")),
    ).toMatch(/'pg_catalog.length' with 2 argument\(s\)/);
    const listed: AllowList = {
      ...allow,
      functions: [...allow.functions, { name: "pg_catalog.pg_sleep", args: ["float8"] }],
    };
    const text = file(GOOD.replace("c.relname as name", "pg_catalog.pg_sleep(1) as name"));
    expect(problems(text, { allow: listed }).join()).toMatch(
      /pg_sleep', which is on the deny-list/,
    );
    expect(check(GOOD.replace("c.relname as name", "public.dblink('x') as name"))).toMatch(
      /not schema-qualified/,
    );
    const dblink: AllowList = {
      ...allow,
      functions: [...allow.functions, { name: "pg_catalog.dblink", args: ["text"] }],
    };
    expect(
      problems(file(GOOD.replace("c.relname as name", "pg_catalog.dblink('x') as name")), {
        allow: dblink,
      }).join(),
    ).toMatch(/deny-list/);
  });

  test("allows current_setting only for a listed setting", () => {
    const read = (setting: string) =>
      single(`select pg_catalog.current_setting('${setting}')::pg_catalog.int4 as v`);
    expect(read("server_version_num")).toBe("");
    expect(read("search_path")).toMatch(/setting that is not on the setting list/);
    expect(
      single("select pg_catalog.current_setting(c.relname) as v from pg_catalog.pg_class c"),
    ).toMatch(/setting that is not on the setting list/);
  });

  test("rejects a user-defined operator, a type off the list and a value function", () => {
    expect(check(GOOD.replace("c0.oid >", "c0.oid operator(public.>)"))).toMatch(
      /not a built-in operator/,
    );
    expect(check(GOOD.replace("c0.oid >", "c0.oid::pg_catalog.regclass >"))).toMatch(
      /type 'pg_catalog.regclass'/,
    );
    expect(check(GOOD.replace("c0.oid >", "c0.oid::oid >"))).toMatch(/type 'oid'/);
    expect(check(GOOD.replace("c.relname as name", "session_user as name"))).toMatch(
      /SVFOP_SESSION_USER/,
    );
  });

  test("requires the five header keys with valid values", () => {
    for (const key of ["query", "purpose", "min-server-version", "page", "deparse"]) {
      const header = HEADER.filter((line) => !line.startsWith(`-- ${key}:`));
      expect(check(GOOD, header)).toMatch(new RegExp(`header is missing '${key}'`));
    }
    expect(
      check(GOOD, [...HEADER.slice(0, 2), "-- min-server-version: 15", ...HEADER.slice(3)]),
    ).toMatch(/'min-server-version' must be/);
    expect(check(GOOD, [...HEADER.slice(0, 3), "-- page: cursor", HEADER[4] ?? ""])).toMatch(
      /'page' must be/,
    );
    expect(check(GOOD, [...HEADER, "-- extra: 1"])).toMatch(/header key 'extra' is not known/);
    expect(check(GOOD, ["-- query: other", ...HEADER.slice(1)])).toMatch(
      /'query' must be the file name/,
    );
    expect(problems(`${HEADER.join("\n")}\n${GOOD}\n`).join()).toMatch(/blank line/);
    expect(problems(file(`-- note\n${GOOD}`)).join()).toMatch(/no comment/);
  });

  test("requires a keyset query to start with page_key and order by it", () => {
    expect(
      check(GOOD.replace("c.oid::pg_catalog.int8 as page_key", "c.oid::pg_catalog.int8 as id")),
    ).toMatch(/start with the output column page_key/);
    expect(check(GOOD.replace("c.oid::pg_catalog.int8 as page_key", "c.oid as page_key"))).toMatch(
      /cast to pg_catalog.int8/,
    );
    expect(check(GOOD.replace("order by page_key", "order by name"))).toMatch(
      /order its result by page_key/,
    );
    expect(check(GOOD.replace(" limit $2::pg_catalog.int4", ""))).toMatch(/must use parameter \$2/);
  });

  test("allows parameters only as the page mode says", () => {
    const stray = GOOD.replace("order by c0.oid", "order by c0.oid, $3::pg_catalog.int4");
    expect(check(stray)).toMatch(/parameter \$3, which this query does not take/);
    expect(single("select $1::pg_catalog.int4 as v")).toMatch(/parameter \$1/);
    const roles = [...HEADER, "-- params: role-names"];
    const withRoles = GOOD.replace(
      ") c order",
      ") c cross join pg_catalog.unnest($3::pg_catalog.text[]) as u(n) order",
    );
    expect(check(withRoles, roles)).toBe("");
    expect(check(GOOD, roles)).toMatch(/must use parameter \$3/);
  });

  test("a field-cap keyset query takes the cap as $3 and no other parameter", () => {
    const cap = [...HEADER, "-- params: field-cap"];
    const withCap = GOOD.replace(
      "c.relname as name",
      "case when pg_catalog.octet_length(c.relname) <= $3::pg_catalog.int4 then c.relname end as name",
    );
    expect(check(withCap, cap)).toBe("");
    // The cap is required where the header declares it, and only at $3.
    expect(check(GOOD, cap)).toMatch(/must use parameter \$3/);
    expect(check(withCap)).toMatch(/parameter \$3, which this query does not take/);
    expect(check(withCap.replace("$3", "$4"), cap)).toMatch(
      /parameter \$4, which this query does not take/,
    );
    const skipsSize = withCap.replace(" limit $2::pg_catalog.int4", "").replace("$3", "$2");
    expect(check(skipsSize, cap)).toMatch(/must use parameter \$3/);
  });

  test("a single-page field-cap query takes the cap as $1 only", () => {
    const cap = [
      ...HEADER.slice(0, 3),
      "-- page: single",
      "-- deparse: false",
      "-- params: field-cap",
    ];
    const statement = (position: number) =>
      `select c.relname as name from pg_catalog.pg_class c where pg_catalog.octet_length(c.relname) <= $${String(position)}::pg_catalog.int4`;
    expect(check(statement(1), cap)).toBe("");
    expect(check(statement(2), cap)).toMatch(/parameter \$2, which this query does not take/);
    expect(check(statement(3), cap)).toMatch(/must use parameter \$1/);
  });

  test("rejects a class or wildcard entry in the allow-list", () => {
    const wild: AllowList = {
      ...allow,
      relations: { "pg_catalog.*": ["oid"], "pg_catalog.pg_class": ["*"] },
      functions: [{ name: "pg_catalog.pg_get_*", args: [] }],
      types: ["pg_catalog.*"],
    };
    expect(checkAllowList(wild)).toHaveLength(4);
  });

  describe("the column exception and the requires header", () => {
    const UM = (columns: string) =>
      `select um.srvname as a, ${columns} from pg_catalog.pg_user_mappings um order by um.srvname`;

    test("a denied relation passes only when every column read is in its exception", () => {
      expect(single(UM("um.usename as b"))).toBe("");
      expect(single(UM("um.umoptions as b"))).toMatch(/pg_user_mappings/);
      expect(single(UM("um.umoptions as b"))).not.toBe("");
    });

    test("an exception does not admit its relation under another name", () => {
      expect(single("select s.srvname as a from pg_catalog.pg_user_mapping s")).not.toBe("");
    });

    const CRON = (columns: string, cap = "") =>
      `select j.jobid as a${columns} from cron.job j ${cap} order by j.jobid`;
    const CAP = "where j.jobid <= $1::pg_catalog.int4";
    const ONE = [...HEADER.slice(0, 3), "-- page: single", "-- deparse: false"];

    test("a relation outside pg_catalog needs a requires header naming it and its columns", () => {
      expect(check(CRON(""), ONE)).toMatch(/requires/);
      const ok = [...ONE, "-- params: field-cap", "-- requires: cron.job (jobid)"];
      expect(check(CRON("", CAP), ok)).toBe("");
      expect(check(CRON(", j.command as c", CAP), ok)).toMatch(/does not list/);
      const two = `select j.jobid as a from cron.job j join vault.secrets v on v.id = j.jobid`;
      expect(check(two, ok)).toMatch(/requires/);
    });

    test("a query with a requires header needs params: field-cap", () => {
      const requires = "-- requires: cron.job (jobid)";
      expect(check(CRON(""), [...ONE, requires])).toContain(
        "its 'requires' header needs params: field-cap",
      );
      expect(check(CRON("", CAP), [...ONE, "-- params: field-cap", requires])).toBe("");
    });

    test("a one-part reference naming a table alias (a whole row) is rejected", () => {
      expect(single(UM("um as x").replace("um.srvname as a", "um.srvname as um"))).toMatch(
        /whole-row/,
      );
      const vault = `select s.id as s, s as x from vault.secrets s order by s.id`;
      const header = [...ONE, "-- requires: vault.secrets (id)"];
      expect(check(vault, header)).toMatch(/whole-row/);
    });
  });
});
