// Live: needs Docker and a started fixture (`npm run fixture:start`); run with NIGHTWELL_LIVE=1.
// The portability proof, second half: the shims `nightwell shims` writes for the fixture are applied to
// stock PostgreSQL 17, the fixture's non-managed schemas are loaded statement by statement, and what fails
// to load is compared with what the report says no shim covers; the claim "policies on user tables outside
// managed schemas" is then tested by one table of cases run on both databases. One container for each
// variant of the roles. The fixture is read and dumped; its policy cases, writes included, run in
// transactions that are rolled back, with explicit ids so no sequence advances, and a test holds its rows
// and sequences to what they were. Output carries object names of the synthetic fixture and SQLSTATEs,
// never a message or a row.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModule } from "libpg-query";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { loadRulePack } from "../../src/engine/pack.ts";
import { splitParent, subjectKey, type Finding, type Subject } from "../../src/model/finding.ts";
import type { Matcher } from "../../src/model/rule.ts";
import { loadShims } from "../../src/shims/load.ts";
import { quoteIdentifier } from "../../src/shims/sql.ts";
import { capture } from "../cli/harness.ts";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { isRow, manifestEntries } from "./manifest.ts";
import {
  attribute,
  buildLoadScript,
  EXPECTED_CASCADES,
  identifiersIn,
  isManagedSchema,
  MISSING_OBJECT_CODES,
  nameable,
  normalizeArgs,
  parseLoadOutput,
  splitDump,
  targetsOf,
  type OracleEntry,
  type Outcome,
  type Statement,
  type Target,
} from "./oracle.ts";
import { ok, PSQL, run, startStock, stockImage } from "./stock.ts";

const FIXTURE = "supabase_db_cellarbook";
const LIVE = process.env["NIGHTWELL_LIVE"] === "1";
const TIMEOUT = 60_000;

// --- which findings keep an object from loading ------------------------------------------------------

/** The leaves of a matcher that select a subject, leaving out the negated ones and the filter on its kind. */
function positiveLeaves(match: Matcher): Matcher[] {
  if ("all" in match) return match.all.flatMap(positiveLeaves);
  if ("any" in match) return match.any.flatMap(positiveLeaves);
  return "not" in match || "subject-kind" in match ? [] : [match];
}

/**
 * The rules that match only on settings read: a setting is read when the expression or body runs, so
 * what such a rule reports cannot block creation.
 */
function readAtRunTime(): Set<string> {
  return new Set(
    loadRulePack().rules.flatMap(({ id, match }) => {
      const leaves = positiveLeaves(match);
      return leaves.length > 0 && leaves.every((leaf) => "reads-setting" in leaf) ? [id] : [];
    }),
  );
}

/**
 * The rules the manifest's oracle modes show to block loading: those a `load-fails` entry expects, leaving
 * out the committed cascades (the oracle records them as no proof), every rule that a `probe-same`
 * entry, which loads and behaves the same, expects too, and every rule on settings read alone.
 */
function blockingRules(): Set<string> {
  const rulesOf = (mode: string): string[] =>
    manifestEntries()
      .filter((entry) => {
        const oracle = entry["oracle"];
        const id = String(entry["id"]);
        return id.startsWith("db.") && !EXPECTED_CASCADES.includes(id) && isRow(oracle) && oracle["mode"] === mode;
      })
      .flatMap((entry) => (entry["expected_rules"] as string[] | undefined) ?? []);
  const same = new Set(rulesOf("probe-same"));
  const late = readAtRunTime();
  return new Set(rulesOf("load-fails").filter((rule) => !same.has(rule) && !late.has(rule)));
}

/**
 * Whether a finding was read from a body PostgreSQL keeps as text. `pg_dump` turns the checking of
 * function bodies off for the load, so what such a body names does not keep the function from loading.
 */
const inUncheckedBody = ({ subject, evidence }: Finding): boolean =>
  subject.kind === "function" && evidence.fact_source === "token-stream";

// --- default privileges the platform's own image sets up -----------------------------------------------

/** The role names a matcher asks for by name. */
function namedRoles(match: Matcher): string[] {
  if ("all" in match) return match.all.flatMap(namedRoles);
  if ("any" in match) return match.any.flatMap(namedRoles);
  if (!("names-role" in match)) return [];
  const spec = match["names-role"];
  return "exact" in spec ? [spec.exact].flat() : [];
}

/** The API roles are those the shims create; the platform's are the others the role rules name. */
function platformRoles(api: ReadonlySet<string>): Set<string> {
  const named = loadRulePack().rules.flatMap(({ category, match }) =>
    category === "role-reference" ? namedRoles(match) : [],
  );
  return new Set(named.filter((role) => !api.has(role)));
}

/** A finding's subject in the shape a statement's targets have. */
function targetOfSubject({ kind, schema, name, signature, parent }: Subject): Target {
  const at = schema === null ? {} : { schema };
  switch (kind) {
    case "column":
    case "column-default":
    case "constraint":
    case "policy":
    case "trigger":
      return { kind, ...at, table: (parent ?? "").slice((schema ?? "").length + 1), name };
    case "function":
      return { kind, ...at, name, args: normalizeArgs(signature ?? "") };
    case "grant": {
      const [on = "", role = "", privilege = ""] = splitParent(parent ?? "", kind) ?? [];
      const target: Target = { kind, on, schema: schema ?? name, name, role, privilege };
      if (on === "function") target.args = normalizeArgs(signature ?? "");
      return target;
    }
    case "default-privilege": {
      const [, role = "", privilege = ""] = splitParent(parent ?? "", kind) ?? [];
      return { kind, ...at, name: `${name}s`, role, privilege };
    }
    case "security-label": {
      const [table = "", column = ""] = name.split(".");
      return { kind, ...at, table, name: column };
    }
    default:
      return { kind, ...at, name };
  }
}

/** The roles an `alter default privileges` statement is FOR; its targets do not carry them. */
function forRoles(statement: Statement): string[] {
  const options = (statement.tree["options"] ?? []) as { DefElem?: { defname?: string; arg?: unknown } }[];
  return options.flatMap(({ DefElem }) => {
    if (DefElem?.defname !== "roles") return [];
    const items = (DefElem.arg as { List?: { items?: { RoleSpec?: { rolename?: string } }[] } }).List?.items;
    return (items ?? []).flatMap((item) => item.RoleSpec?.rolename ?? []);
  });
}

const label = ({ kind, schema, name, signature, parent }: Subject): string =>
  `${kind} ${JSON.stringify([schema, name, signature, parent].filter((part) => part !== null))}`;

// --- policy cases --------------------------------------------------------------------------------------

const ADA = "00000000-0000-4000-8000-000000000001";
const BEN = "00000000-0000-4000-8000-000000000002";
const CY = "00000000-0000-4000-8000-000000000003";
const NOBODY = "00000000-0000-4000-8000-000000000099";
const CELLAR_ONE = "10000000-0000-4000-8000-000000000001";
const CELLAR_TWO = "10000000-0000-4000-8000-000000000002";

const claimsOf = (sub: string, more: Record<string, unknown> = {}): string =>
  JSON.stringify({ sub, role: "authenticated", ...more });
const EMAIL = { email: "ada@example.com" };

interface Case {
  name: string;
  role: "anon" | "authenticated" | "service_role";
  claims: string | null;
  /** A `select count(*)`, or a write whose row count is the result. */
  sql: string;
  /** Rows, or `error <sqlstate>`. */
  expected: string;
}

const count = (table: string): string => `select count(*) from public.${table};`;
const read = (name: string, sub: string, table: string, rows: number): Case => ({
  name,
  role: "authenticated",
  claims: claimsOf(sub),
  sql: count(table),
  expected: String(rows),
});
const write = (name: string, claims: string, sql: string, expected: string): Case => ({
  name,
  role: "authenticated",
  claims,
  sql,
  expected,
});

const note = (id: number, bottle: number, author: string): string =>
  `insert into public.tasting_notes (id, bottle_id, author_id, tasted_on, score) overriding system value
values (${String(id)}, ${String(bottle)}, '${author}', '2026-06-01', 80);`;
const cellar = (creator: string): string =>
  `insert into public.cellars (id, name, created_by) values ('20000000-0000-4000-8000-000000000001', 'x', '${creator}');`;
const rename = (id: string): string => `update public.profiles set display_name = 'x' where id = '${id}';`;

const CASES: Case[] = [
  read("ada reads her membership", ADA, "members", 1),
  read("ben reads his memberships", BEN, "members", 2),
  read("ada reads her cellar", ADA, "cellars", 1),
  read("ben reads both cellars", BEN, "cellars", 2),
  read("ada reads her cellar's bottles", ADA, "bottles", 3),
  read("cy reads his cellar's bottles", CY, "bottles", 2),
  read("ada reads her cellar's notes", ADA, "tasting_notes", 3),
  read("ben reads all notes", BEN, "tasting_notes", 5),
  read("ada reads her profile", ADA, "profiles", 1),
  ...["members", "cellars", "bottles", "tasting_notes", "profiles"].map((table) =>
    read(`another subject reads no ${table}`, NOBODY, table, 0),
  ),
  ...(
    [
      ["no claims", null, "0"],
      ["empty claims", "", "0"],
      ["claims without a subject", "{}", "0"],
      ["malformed claims", "{not json", "error 22P02"],
    ] as const
  ).flatMap(([name, claims, expected]) =>
    ["members", "cellars", "bottles", "profiles"].map(
      (table): Case => ({ name: `${name}: ${table}`, role: "authenticated", claims, sql: count(table), expected }),
    ),
  ),
  {
    name: "the admin claim reads every profile",
    role: "authenticated",
    claims: claimsOf(ADA, { app_metadata: { cellar_admin: true } }),
    sql: count("profiles"),
    expected: "3",
  },
  { name: "anon reads the public cellar", role: "anon", claims: null, sql: count("cellars"), expected: "1" },
  { name: "anon has no bottles", role: "anon", claims: null, sql: count("bottles"), expected: "error 42501" },
  write("ada creates a cellar", claimsOf(ADA), cellar(ADA), "1"),
  write("ada cannot create a cellar as ben", claimsOf(ADA), cellar(BEN), "error 42501"),
  write("ada adds a note", claimsOf(ADA, EMAIL), note(900001, 1, ADA), "1"),
  write("a note needs an email claim", claimsOf(ADA), note(900002, 1, ADA), "error 42501"),
  write("a note needs its author", claimsOf(ADA, EMAIL), note(900003, 1, BEN), "error 42501"),
  write("cy adds no note to another cellar", claimsOf(CY, EMAIL), note(900004, 1, CY), "error 42501"),
  write("ada renames herself", claimsOf(ADA), rename(ADA), "1"),
  write("ben does not rename ada", claimsOf(BEN), rename(ADA), "0"),
  write(
    "ada cannot take another id",
    claimsOf(ADA),
    `update public.profiles set id = '${NOBODY}' where id = '${ADA}';`,
    "error 42501",
  ),
  write("cy updates no bottle of cellar one", claimsOf(CY), "update public.bottles set quantity = 0 where id = 1;", "0"),
  write(
    "ada moves no bottle to a cellar she is not in",
    claimsOf(ADA),
    `update public.bottles set cellar_id = '${CELLAR_TWO}' where cellar_id = '${CELLAR_ONE}' and id = 1;`,
    "error 42501",
  ),
  ...["members", "profiles", "bottles"].map(
    (table, index): Case => ({
      name: `the service role reads all ${table}`,
      role: "service_role",
      claims: null,
      sql: count(table),
      expected: String([4, 3, 5][index]),
    }),
  ),
];

/** The transaction of one case: switch role, set the claims for the transaction, run, roll back. */
function script({ role, claims, sql }: Pick<Case, "role" | "claims" | "sql">): string {
  const set = claims === null ? "" : `select set_config('request.jwt.claims', '${claims}', true) \\g /dev/null\n`;
  const rows = sql.startsWith("select") ? "" : "\\echo :ROW_COUNT\n";
  return `begin;\nset local role ${role};\n${set}${sql}\n${rows}rollback;\n`;
}

async function psql(container: string, sql: string, user = "postgres"): Promise<string> {
  const result = await run(
    "docker",
    ["exec", "-i", container, "psql", "-U", user, "-d", "postgres", "-X", "-q", "-At"].concat([
      "-v",
      "ON_ERROR_STOP=1",
      "-v",
      "VERBOSITY=sqlstate",
      "-f",
      "-",
    ]),
    sql,
  );
  if (result.code === 0) return result.stdout.trim();
  const code = /ERROR:\s+([0-9A-Z]{5})/.exec(result.stderr)?.[1];
  if (code === undefined) throw new Error(`psql exited with ${String(result.code)}`);
  return `error ${code}`;
}

async function cases(container: string, user: (role: Case["role"]) => string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const one of CASES) out[one.name] = await psql(container, script(one), user(one.role));
  return out;
}

const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");

// --- the proof -----------------------------------------------------------------------------------------

interface Emitted {
  id: string;
  stage: string;
  apply: string;
  remove: string;
}

const CATALOG = `select 'role ' || rolname from pg_catalog.pg_roles
union all select 'schema ' || nspname from pg_catalog.pg_namespace where nspname !~ '^pg_t'
union all select case when c.relkind in ('r', 'p') then 'table ' else 'relation ' end || n.nspname || '.' || c.relname
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where c.relkind not in ('i', 'I', 't', 'c') and n.nspname !~ '^pg_t'
union all select 'function ' || n.nspname || '.' || p.proname || '(' || coalesce((
    select string_agg('pg_catalog.' || t.typname, ',' order by a.ord)
    from unnest(p.proargtypes) with ordinality a(oid, ord) join pg_catalog.pg_type t on t.oid = a.oid), '') || ')'
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
union all select 'policy ' || c.oid::pg_catalog.regclass::text || ' ' || p.polname
  from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid
order by 1;`;

// The fixture's rows and sequences in the schema the cases write to.
const FIXTURE_STATE = `${["cellars", "members", "profiles", "bottles", "tasting_notes"]
  .map((table) => `select '${table} ' || md5(string_agg(x::text, ',' order by x::text)) from public.${table} x;`)
  .join("\n")}
select sequencename || ' ' || coalesce(last_value::text, '-') from pg_sequences where schemaname = 'public' order by 1;
select 'messages ' || count(*) from realtime.messages;`;

describe.skipIf(!LIVE)("the portability proof", { timeout: TIMEOUT }, () => {
  const set = loadShims();
  const api = new Set(
    set.shims.flatMap(({ objects }) => objects.filter(({ kind }) => kind === "role").map(({ name }) => name)),
  );
  const platform = platformRoles(api);
  const token = randomBytes(8).toString("hex");
  const directory = LIVE ? mkdtempSync(join(tmpdir(), "nightwell-portability-")) : "";
  const blocking = blockingRules();
  let findings: Finding[] = [];
  let statements: Statement[] = [];
  let users: string[] = [];
  let extensions: string[] = [];
  let fixtureState = "";
  let image = "";

  const fixtureQuery = async (sql: string): Promise<string[]> =>
    lines(await ok("docker", ["exec", "-i", FIXTURE, ...PSQL, "-At", "-v", "ON_ERROR_STOP=1", "-f", "-"], sql));

  async function cli(argv: string[]): Promise<string> {
    const result = await capture(argv);
    expect(result.code, result.err).toBe(0);
    return result.out;
  }

  beforeAll(async () => {
    await loadModule();
    image = await stockImage();
    const report = JSON.parse(await cli(["audit", "--db", FIXTURE_DATABASE_URL, "--format", "json"])) as {
      findings: Finding[];
    };
    findings = report.findings.filter((finding) => finding.location.input === "database");
    fixtureState = (await fixtureQuery(FIXTURE_STATE)).join("\n");
    users = await fixtureQuery("select id from auth.users order by 1;");
    extensions = await fixtureQuery(
      "select extname from pg_extension where extnamespace = 'extensions'::regnamespace order by 1;",
    );
    const names = (await fixtureQuery("select nspname from pg_namespace order by 1;")).filter(
      (name) => !isManagedSchema(name),
    );
    const dump = await ok("docker", [
      "exec",
      FIXTURE,
      "pg_dump",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "--column-inserts",
      ...names.flatMap((name) => ["-n", `"${name.replaceAll('"', '""')}"`]),
    ]);
    statements = splitDump(dump);
  }, TIMEOUT);

  afterAll(() => {
    if (directory !== "") rmSync(directory, { recursive: true, force: true });
  });

  test("the fixture was audited and dumped", () => {
    expect(findings.length).toBeGreaterThan(0);
    expect(statements.length).toBeGreaterThan(0);
    console.info(`blocking rules: ${[...blocking].sort().join(" ")}`);
  });

  describe.each([
    { variant: "roles", flags: [] as string[] },
    { variant: "roles-no-bypass", flags: ["--no-bypass-role"] },
  ])("with $variant", ({ variant, flags }) => {
    const container = `nightwell_proof_${variant.replaceAll("-", "_")}_${token}`;
    const out = join(directory, variant);
    let emitted: Emitted[] = [];
    let start = "";
    let added: string[] = [];
    let lost: string[] = [];
    let grants: string[] = [];
    let addedLate: string[] = [];
    let outcomes: Outcome[] = [];
    let met = new Set<string>();
    const refused: string[] = [];

    /** An `alter default privileges` of the platform's own: set for its roles, to no API role. */
    const platformsOwn = (statement: Statement): boolean => {
      const grantors = forRoles(statement);
      const targets = targetsOf(statement);
      return (
        grantors.length > 0 &&
        grantors.every((role) => platform.has(role)) &&
        targets.length > 0 &&
        targets.every(({ kind, role }) => kind === "default-privilege" && !api.has(role ?? ""))
      );
    };

    const stock = (sql: string, user?: string): Promise<string> => psql(container, sql, user);
    const file = (name: string): string => readFileSync(join(out, name), "utf8");
    const apply = async (sql: string): Promise<void> => {
      expect(await stock(sql)).not.toMatch(/^error /);
    };
    const catalog = async (): Promise<string[]> => lines(await stock(CATALOG));
    const dumpAll = async (): Promise<string> =>
      (await ok("docker", ["exec", container, "pg_dumpall", "-U", "postgres", "--no-role-passwords"]))
        // Recent minor versions fence the dump with a random key.
        .replaceAll(/^\\(un)?restrict .*$/gm, "");

    beforeAll(async () => {
      await cli(["shims", "--db", FIXTURE_DATABASE_URL, "--out", out, ...flags]);
      emitted = (JSON.parse(file("index.json")) as { shims: Emitted[] }).shims;
      await startStock(container, image);
      // The dump creates schema public itself; stock PostgreSQL ships an empty one.
      await apply("drop schema public;");
      start = await dumpAll();
    }, TIMEOUT);

    beforeAll(async () => {
      const before = await catalog();
      const unchanged = new Set(lines(start));
      for (const shim of emitted.filter((one) => one.stage === "before-schema")) await apply(file(shim.apply));
      const after = await catalog();
      added = after.filter((line) => !before.includes(line));
      lost = before.filter((line) => !after.includes(line));
      grants = lines(await dumpAll()).filter((line) => /^(GRANT|REVOKE|ALTER) /.test(line) && !unchanged.has(line));

      // What the header of extensions-schema asks of the user: the extensions the target offers.
      const offered = new Set(lines(await stock("select name from pg_available_extensions;")));
      for (const name of extensions.filter((one) => offered.has(one))) {
        await apply(`create extension ${quoteIdentifier(name, "test")} with schema extensions;`);
      }
      met = new Set(
        lines(
          await stock(`select 'extensions.' || proname from pg_proc where pronamespace = to_regnamespace('extensions')
union select 'extensions.' || typname from pg_type where typnamespace = to_regnamespace('extensions');`),
        ),
      );
      // What the header of auth-users asks of the user: the user ids, before the keys are validated.
      for (const id of users) await apply(`insert into auth.users (id) values ('${id}');`);

      const loaded = await ok(
        "docker",
        ["exec", "-i", container, ...PSQL, "-q", "-f", "-"],
        buildLoadScript(statements, token),
      );
      outcomes = parseLoadOutput(loaded, token, statements.length);
    }, TIMEOUT);

    beforeAll(async () => {
      const before = await catalog();
      for (const shim of emitted.filter((one) => one.stage === "after-schema")) {
        const result = await stock(file(shim.apply));
        if (result.startsWith("error ")) refused.push(`${shim.id}: ${result}`);
      }
      addedLate = (await catalog()).filter((line) => !before.includes(line));
    }, TIMEOUT);

    afterAll(async () => {
      await run("docker", ["rm", "-f", "-v", container]);
    }, TIMEOUT);

    test("the shims change the catalog by the objects the index states, and nothing else", () => {
      const stated = emitted
        .filter((one) => one.stage === "before-schema")
        .flatMap((one) => set.shims.find((shim) => shim.id === one.id)?.objects ?? [])
        .map(({ kind, name }) => `${kind} ${name}`);
      expect([...added].sort()).toEqual([...new Set(stated)].sort());
      expect(lost).toEqual([]);
      // Grants and alterations are not objects the index lists: each new one must at least name one of them.
      const names = stated.map((line) => line.slice(line.indexOf(" ") + 1).split("(")[0] ?? "");
      expect(grants.filter((line) => !names.some((name) => line.includes(name)))).toEqual([]);
    });

    test("the after-schema scripts, as written, apply to the loaded schema", () => {
      expect(refused).toEqual([]);
    });

    test("the after-schema shims add one policy on each table with row security, and nothing else", async () => {
      const tables = lines(
        await stock(`select 'policy ' || c.oid::regclass::text || ' nightwell_service_role'
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relrowsecurity and c.relkind in ('r', 'p') and not c.relispartition
and n.nspname not in ('auth', 'extensions') order by 1;`),
      );
      expect([...addedLate].sort()).toEqual(variant === "roles-no-bypass" ? tables.sort() : []);
    });

    // The snapshot rolls a partition up to its root, so a partition's own row security gets no policy.
    test("the service role reads a partition with row security only through its root without bypass", async () => {
      const count = (suffix: string): Promise<string> =>
        stock(`set role service_role; select count(*) from public.tasting_notes${suffix};`, "nightwell_service_login");
      expect(await count("")).toBe("5");
      expect(await count("_2026")).toBe(variant === "roles" ? "3" : "0");
      expect(await psql(FIXTURE, "set role service_role; select count(*) from public.tasting_notes_2026;", "postgres")).toBe(
        "3",
      );
    });

    test("exactly the objects reported as not covered fail to load", () => {
      const reported = findings.filter(
        (finding) =>
          blocking.has(finding.rule_id) &&
          finding.shim === undefined &&
          !inUncheckedBody(finding) &&
          !(finding.rule_id === "db.ext.schema-qualified-call" && met.has(finding.evidence.matched)),
      );
      const kept = findings.filter(
        (one) => blocking.has(one.rule_id) && one.shim === undefined && inUncheckedBody(one),
      );
      const subjects = new Map(reported.map(({ subject }) => [subjectKey(subject), subject]));
      // Objects of a managed schema are not in a schema dump.
      const dumped = [...subjects].filter(
        ([, { kind, schema, name }]) => !isManagedSchema(schema ?? (kind === "grant" ? name : "public")),
      );
      const entries: OracleEntry[] = dumped.map(([id, subject]) => ({
        id,
        kind: "tie",
        mode: "load-fails",
        probe: "",
        failsOn: [],
        objects: [targetOfSubject(subject)],
        postgresMajor: undefined,
      }));
      const { byEntry } = attribute(statements, entries);
      const own = new Map(
        dumped.map(([id, subject]) => {
          const indexes = byEntry.get(id) ?? [];
          if (subject.kind !== "default-privilege") return [id, indexes] as const;
          const role = splitParent(subject.parent ?? "", subject.kind)?.[0] ?? "";
          return [
            id,
            indexes.filter((index) => {
              const statement = statements[index];
              return statement !== undefined && forRoles(statement).includes(role);
            }),
          ] as const;
        }),
      );

      const failed = (index: number): boolean => outcomes[index]?.ok === false;
      const absent = dumped.filter(([id]) => own.get(id)?.length === 0).map(([, subject]) => label(subject));
      const loadedAnyway = dumped
        .filter(([id]) => (own.get(id)?.length ?? 0) > 0 && !own.get(id)?.some(failed))
        .map(([, subject]) => label(subject));

      const expected = new Set([...own.values()].flat());
      // A reported foreign server is not in a schema dump, so what needs it depends on a reported object.
      const uncreated = new Set(
        findings
          .filter(({ subject, shim }) => subject.kind === "foreign-server" && shim === undefined)
          .map(({ subject }) => subject.name),
      );
      const stockOnly: string[] = [];
      const dependents: string[] = [];
      const unreported: string[] = [];
      for (const statement of statements) {
        const outcome = outcomes[statement.index];
        if (outcome === undefined || outcome.ok) continue;
        const targets = targetsOf(statement);
        const what = `#${String(statement.index)} ${statement.kind} ${JSON.stringify(
          targets.slice(0, 1).map(({ kind, schema, table, name }) => [kind, schema, table, name]),
        )} ${outcome.sqlstate}`;
        if (!expected.has(statement.index) && platformsOwn(statement)) {
          stockOnly.push(`${what} (FOR ${forRoles(statement).join(", ")})`);
          continue;
        }
        if (!expected.has(statement.index)) {
          const named = identifiersIn(outcome.message);
          const dependsOn = [...uncreated].filter((name) => named.has(name));
          if (MISSING_OBJECT_CODES.has(outcome.sqlstate) && dependsOn.length > 0) {
            dependents.push(`${what} (depends on ${dependsOn.join(", ")})`);
          } else unreported.push(what);
        }
        for (const name of nameable(targets)) uncreated.add(name);
      }

      const failing = dumped.filter(([id]) => own.get(id)?.some(failed)).map(([, subject]) => label(subject));
      console.info(
        [
          `[${variant}] statements ${String(statements.length)}, failed ${String(outcomes.filter((one) => !one.ok).length)}`,
          `expected to fail (reported, no shim), ${String(dumped.length)}:`,
          ...dumped.map(([, subject]) => `  ${label(subject)}`).sort(),
          `of those, failed, ${String(failing.length)}`,
          `reported but not in a schema dump (managed schemas), ${String(subjects.size - dumped.length)}`,
          `reported, in no statement of the dump: ${String(absent.length)}`,
          ...absent.map((one) => `  ${one}`),
          `MISMATCH reported as not covered, but loaded: ${String(loadedAnyway.length)}`,
          ...loadedAnyway.map((one) => `  ${one}`),
          `not reported, in a function body that is not checked at load, ${String(kept.length)}:`,
          ...kept.map((one) => `  ${label(one.subject)} ${one.rule_id}`),
          `the platform's own default privileges, not reported, failing on stock, ${String(stockOnly.length)}:`,
          ...stockOnly.map((one) => `  ${one}`),
          `failed only because an earlier object failed, ${String(dependents.length)}:`,
          ...dependents.map((one) => `  ${one}`),
          `MISMATCH failed, but not reported as not covered: ${String(unreported.length)}`,
          ...unreported.map((one) => `  ${one}`),
        ].join("\n"),
      );
      expect(dumped.length).toBeGreaterThan(0);
      expect({ absent, loadedAnyway, unreported }).toEqual({ absent: [], loadedAnyway: [], unreported: [] });
    });

    const login = (role: Case["role"]): string =>
      role === "service_role" ? "nightwell_service_login" : "nightwell_user_login";

    test("policies decide the same on both databases", async () => {
      const expected = Object.fromEntries(CASES.map((one) => [one.name, one.expected]));
      expect(Object.keys(expected)).toHaveLength(CASES.length);
      expect(CASES.some((one) => Number(one.expected) > 0)).toBe(true);
      expect(await cases(FIXTURE, () => "postgres")).toEqual(expected);
      expect(await cases(container, login)).toEqual(expected);
    });

    test("a write that fires a trigger the report does not cover works only on the platform", async () => {
      const uncovered = findings.filter(
        (finding) => finding.subject.kind === "trigger" && finding.subject.name === "broadcast_tasting_room",
      );
      expect(uncovered.length).toBeGreaterThan(0);
      expect(uncovered.filter((finding) => finding.shim !== undefined)).toEqual([]);
      const update = script({
        role: "authenticated",
        claims: claimsOf(ADA),
        sql: "update public.bottles set quantity = quantity where id = 1;",
      });
      expect(await psql(FIXTURE, update)).toBe("1");
      expect(await stock(update, "nightwell_user_login")).toBe("error 3F000");
    });

    test("the self-check catches an owner connection, a forged role claim and a session-level claim", async () => {
      const check = (claimsSet: boolean): string =>
        `select problem from nightwell_shim.self_check(${String(claimsSet)}) order by 1;`;
      const inTransaction = (claims: string, claimsSet: boolean): string =>
        script({ role: "authenticated", claims, sql: check(claimsSet) });
      const user = "nightwell_user_login";

      expect(await stock(inTransaction(claimsOf(ADA), true), user)).toBe("");
      const owner = lines(await stock(check(false)));
      expect(owner).toContain("the current role bypasses row security");
      expect(owner).toContain("the current or login role owns this table, so its policies are not enforced for it");

      const forged = JSON.stringify({ sub: ADA, role: "service_role" });
      expect(await stock(inTransaction(forged, true), user)).toBe("the role claim is not the current role");

      // One connection used for two requests, as behind a pooler: the first sets its claims for the session.
      const reused = (claimsForSession: boolean): string =>
        `select set_config('request.jwt.claims', '${claimsOf(ADA)}', ${String(!claimsForSession)}) \\g /dev/null
begin;
set local role authenticated;
${check(false)}
${count("members")}
commit;`;
      expect(lines(await stock(reused(false), user))).toEqual(["0"]);
      expect(lines(await stock(reused(true), user))).toEqual(["claims are set at session level", "1"]);
    });

    test("the login role for user traffic cannot switch to the bypass role", async () => {
      expect(await stock("set role service_role;", "nightwell_user_login")).toBe("error 42501");
      expect(await stock("set role service_role; select current_user;", "nightwell_service_login")).toBe(
        "service_role",
      );
      expect(await stock("select rolbypassrls from pg_roles where rolname = 'service_role';")).toBe(
        variant === "roles" ? "t" : "f",
      );
    });

    test("removal leaves the catalog, roles included, as it was at the start", async () => {
      for (const name of lines(await stock("select extname from pg_extension where extname <> 'plpgsql';"))) {
        await apply(`drop extension ${quoteIdentifier(name, "test")} cascade;`);
      }
      const demo = lines(
        await stock(`select nspname from pg_namespace where nspname !~ '^pg_'
and nspname not in ('information_schema', 'auth', 'extensions', 'nightwell_shim');`),
      );
      for (const name of demo) await apply(`drop schema ${quoteIdentifier(name, "test")} cascade;`);
      if (users.length > 0) await apply("delete from auth.users;");
      for (const shim of emitted.toReversed()) await apply(file(shim.remove));
      expect(await dumpAll()).toBe(start);
    });
  });

  test("the cases left the fixture's rows and sequences as they were", async () => {
    expect((await fixtureQuery(FIXTURE_STATE)).join("\n")).toBe(fixtureState);
  });
});
