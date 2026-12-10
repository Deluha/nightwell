// Live: needs the fixture started (`npm run fixture:start`) with its database container and
// NIGHTWELL_LIVE=1. It runs the shipped sql/scanner-role.sql in the container, scans as the fixture's
// owner role and as the new role, and compares the two. The role is dropped at the end.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { collectSnapshot, type CollectOptions } from "../../src/collect/collect.ts";
import { loadQueries } from "../../src/collect/queries.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { FIXTURE_DATABASE_URL } from "./fixture-url.ts";

const LIVE = process.env["NIGHTWELL_LIVE"] === "1";
const CONTAINER = process.env["NIGHTWELL_FIXTURE_DB_CONTAINER"] ?? "supabase_db_cellarbook";
const ROLE = "nightwell_scanner";
const SCANNER_SQL = readFileSync("sql/scanner-role.sql", "utf8");

// For the refused-statement test only: one shipped query's text is swapped for a read the role is
// not granted. The swap happens in place, so the session still accepts the object as a shipped one.
const swap = vi.hoisted(() => ({ query: null as string | null, sql: "" }));
vi.mock("../../src/collect/queries.ts", async (importActual) => {
  const actual = await importActual<typeof import("../../src/collect/queries.ts")>();
  return {
    ...actual,
    loadQueries: () =>
      actual.loadQueries().map((query) => {
        if (query.name === swap.query) (query as { sql: string }).sql = swap.sql;
        return query;
      }),
  };
});

/** Runs SQL as the fixture's owner role inside the database container. */
function psqlRun(
  sql: string,
  user = "postgres",
  ...variables: string[]
): { stdout: string; notices: string } {
  const args = ["exec", "-i", CONTAINER, "psql", "-U", user, "-d", "postgres", "-At"];
  for (const variable of variables) args.push("-v", variable);
  args.push("-v", "ON_ERROR_STOP=1", "-f", "-");
  const run = spawnSync("docker", args, { input: sql, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`psql failed: ${run.stderr}`);
  // NOTICEs go to standard error: the scanner file's grants are listed there.
  return { stdout: run.stdout, notices: run.stderr };
}

function psql(sql: string, user = "postgres", ...variables: string[]): string {
  return psqlRun(sql, user, ...variables).stdout;
}

// The owner granted each privilege, so the owner revokes it; only then can the role be dropped.
const COLUMNS = {
  "cron.job": "jobid, jobname, schedule, command, active",
  "vault.secrets": "name",
  "storage.buckets": "id, name, public",
  "pgmq.meta": "queue_name, is_partitioned, is_unlogged",
};
const DROP = `
  do $$ begin
    if exists (select 1 from pg_roles where rolname = '${ROLE}') then
      ${Object.entries(COLUMNS)
        .map(([table]) => {
          const schema = table.split(".")[0] ?? "";
          return `if exists (select 1 from pg_namespace where nspname = '${schema}') then
        revoke select on ${table} from ${ROLE};
        revoke usage on schema ${schema} from ${ROLE};
      end if;`;
        })
        .join("\n      ")}
      execute format('revoke connect on database %I from ${ROLE}', current_database());
      drop role ${ROLE};
    end if;
  end $$;`;

// The shipped query's can_write column, read as whichever role the session has set.
const POSTURE_QUERY = readFileSync("queries/connecting-role.sql", "utf8")
  .split("\n\n")
  .slice(1)
  .join("\n\n")
  .replace(/;\s*$/, "");

// One psql call runs every case between begin and rollback, so nothing persists even if it is killed.
// Each case has its own role (a role's grants on one case's table must not reach another's), sets it,
// reads the shipped query's can_write and resets the role. `grants` is written for that role.
type PostureCase = { label: string; grants: (role: string) => string };
function postureProbe(cases: PostureCase[]): Map<string, string> {
  const body = cases
    .map(({ label, grants }) => {
      const role = `nightwell_colwrite_probe_${label}`;
      return `
        create table public.t_${label} (a int, b int);
        revoke all on public.t_${label} from public;
        create role ${role};
        grant ${role} to current_user with set true;
        ${grants(role)}
        set role ${role};
        select '${label}', q.can_write from (${POSTURE_QUERY}) q;
        reset role;`;
    })
    .join("\n");
  const out = psql(`begin;${body}
    rollback;`);
  return new Map(
    out
      .trim()
      .split("\n")
      .filter((line) => line.includes("|"))
      .map((line) => {
        const [label = "", value = ""] = line.split("|");
        return [label, value];
      }),
  );
}

const base: Omit<CollectOptions, "connectionString"> = {
  keptStrings: { exact: [], prefix: [] },
  roleNames: ["anon", "authenticated"],
  keptSettingValues: [],
  toolVersion: "0.0.0-test",
};

const scannerUrl = (password: string): string => {
  const url = new URL(FIXTURE_DATABASE_URL);
  url.username = ROLE;
  url.password = password;
  return url.href;
};

describe.skipIf(!LIVE)("the scanner role against the owner role", () => {
  let owner: CatalogSnapshot;
  let scanner: CatalogSnapshot;
  let password: string;
  let notices: string;

  beforeAll(async () => {
    psql(DROP);
    const nextYear = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
    notices = psqlRun(SCANNER_SQL, "postgres", `valid_until=${nextYear}`).notices;
    password = randomUUID();
    psql(`alter role ${ROLE} password '${password}';`);
    owner = await collectSnapshot({ ...base, connectionString: FIXTURE_DATABASE_URL });
    scanner = await collectSnapshot({ ...base, connectionString: scannerUrl(password) });
  }, 180_000);

  afterAll(() => {
    psql(DROP);
  });

  test("the file reports each column grant as granted", () => {
    for (const table of Object.keys(COLUMNS))
      expect(notices).toContain(`granted: select on ${table} (`);
    expect(notices).not.toContain("not granted");
  });

  test("the scanner holds no role power; the owner's posture is the fixture owner role's", () => {
    // The local stack grants write on some of its own relations to PUBLIC, which every role holds;
    // can_write counts only write access beyond PUBLIC's, so the scanner has none.
    expect(scanner.header.connecting_role).toEqual({
      superuser: false,
      bypass_rls: false,
      owns_user_tables: false,
      can_write: false,
    });
    const real = psql(
      `select rolsuper, rolbypassrls from pg_roles where rolname = current_user;`,
    ).trim();
    const [superuser, bypass] = real.split("|");
    expect(owner.header.connecting_role).toMatchObject({
      superuser: superuser === "t",
      bypass_rls: bypass === "t",
    });
    expect(owner.header.connecting_role.owns_user_tables).toBe(true);
    expect(owner.header.connecting_role.can_write).toBe(true);
  });

  test("can_write counts a write on a column the role has and PUBLIC does not", () => {
    const result = postureProbe([
      { label: "a", grants: (role) => `grant update (a) on public.t_a to ${role};` },
      { label: "b", grants: () => "grant update (a) on public.t_b to public;" },
      {
        label: "c",
        grants: (role) =>
          `grant update on public.t_c to ${role}; grant update (b) on public.t_c to public;`,
      },
      { label: "d", grants: (role) => `grant insert (a) on public.t_d to ${role};` },
      { label: "e", grants: (role) => `grant delete on public.t_e to ${role};` },
      { label: "f", grants: (role) => `grant truncate on public.t_f to ${role};` },
      {
        label: "g",
        grants: (role) =>
          `grant delete on public.t_g to ${role}; grant delete on public.t_g to public;`,
      },
      { label: "h", grants: () => "grant insert on public.t_h to public;" },
    ]);
    expect(Object.fromEntries(result)).toEqual({
      a: "t",
      b: "f",
      c: "t",
      d: "t",
      e: "t",
      f: "t",
      g: "f",
      h: "f",
    });
  });

  test("a query whose result differs has a named gap, and none is complete with fewer rows", () => {
    // The pre-check is no coverage entry of its own: it only decides the gaps of the others.
    const names = loadQueries()
      .map((query) => query.name)
      .filter((name) => name !== "relation-check");
    expect(scanner.coverage.map((entry) => entry.query)).toEqual(
      owner.coverage.map((entry) => entry.query),
    );
    expect(scanner.coverage.map((entry) => entry.query).sort()).toEqual([...names].sort());
    for (const entry of owner.coverage) {
      const other = scanner.coverage.find((candidate) => candidate.query === entry.query);
      if (other === undefined)
        throw new Error(`${entry.query} is missing from the scanner's coverage`);
      const differs = other.rows !== entry.rows || other.status !== entry.status;
      if (differs) {
        // Reported in the run's output so the differences are on record.
        console.info(
          `differs: ${entry.query} owner ${entry.status}/${String(entry.rows)} scanner ${other.status}/${String(other.rows)}`,
        );
        expect(other.status, entry.query).not.toBe("complete");
      }
      if (other.status === "complete")
        expect(other.rows, entry.query).toBeGreaterThanOrEqual(entry.rows);
    }
  });

  test("the pre-check as the scanner: row security applies to cron.job and storage.buckets, pgmq.meta and Vault names are readable", () => {
    const check = readFileSync("queries/relation-check.sql", "utf8")
      .split("\n\n")
      .slice(1)
      .join("\n\n")
      .replace(/;\s*$/, "");
    const probe = (schema: string, relation: string, columns: string): string =>
      `execute rc('${schema}', '${relation}', array[${columns
        .split(", ")
        .map((column) => `'${column}'`)
        .join(", ")}]);`;
    const out = psql(`begin;
      prepare rc(text, text, text[]) as ${check};
      grant ${ROLE} to current_user with set true;
      set local role ${ROLE};
      ${probe("cron", "job", COLUMNS["cron.job"])}
      ${probe("storage", "buckets", COLUMNS["storage.buckets"])}
      ${probe("vault", "secrets", COLUMNS["vault.secrets"])}
      ${probe("pgmq", "meta", COLUMNS["pgmq.meta"])}
      rollback;`);
    // Each line is present|readable|row_security_applies.
    const [cron, buckets, vault, pgmq] = out
      .trim()
      .split("\n")
      .filter((line) => /^[tf]\|[tf]\|[tf]$/.test(line));
    expect(cron).toBe("t|t|t");
    expect(buckets).toBe("t|t|t");
    expect(vault).toBe("t|t|f");
    expect(pgmq).toBe("t|t|f");
  });

  test("the fingerprint is read by the owner; the scanner is given no grant on the two migration relations, so it has a named gap and no value", () => {
    expect(owner.platform_migrations.auth).not.toBeNull();
    expect(owner.platform_migrations.storage).not.toBeNull();
    expect(scanner.platform_migrations).toEqual({ auth: null, storage: null });
    for (const query of ["auth-migration", "storage-migration"]) {
      expect(scanner.coverage.find((entry) => entry.query === query)?.status).toBe("no-privilege");
    }
  });

  test("the queue list is complete for the scanner; cron jobs are row-filtered", () => {
    const status = (result: typeof scanner, query: string) =>
      result.coverage.find((entry) => entry.query === query)?.status;
    expect(status(scanner, "queues")).toBe("complete");
    expect(status(scanner, "cron-jobs")).toBe("row-filtered");
  });

  test("a statement the role may not run is no-privilege, never an empty result", async () => {
    swap.query = "comments";
    swap.sql =
      "select count(s.secret)::pg_catalog.int8 as page_key from vault.secrets s where $1::pg_catalog.oid is not null and $2::pg_catalog.int4 > 0";
    try {
      const refused = await collectSnapshot({ ...base, connectionString: scannerUrl(password) });
      const entry = refused.coverage.find((candidate) => candidate.query === "comments");
      expect(entry?.status).toBe("no-privilege");
      expect(entry?.rows).toBe(0);
      expect(refused.comments).toEqual([]);
    } finally {
      swap.query = null;
    }
  }, 60_000);
});

describe.skipIf(!LIVE)("sql/scanner-role.sql grant reports", () => {
  beforeAll(() => {
    psql(DROP);
  });

  test("a privilege that only PUBLIC gives is reported as not granted", () => {
    // A role with select on some cron.job columns, without grant option, cannot grant them, yet
    // has_column_privilege and has_database_privilege answer true through PUBLIC. The whole file runs
    // as that role inside one transaction that is rolled back.
    const granter = "nightwell_granter_probe";
    const run = spawnSync(
      "docker",
      ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-At"].concat([
        "-v",
        "ON_ERROR_STOP=1",
        "-v",
        "valid_until=2099-01-01",
        "-f",
        "-",
      ]),
      {
        input: `begin;
          create role ${granter} createrole;
          grant select (jobid, jobname) on cron.job to ${granter};
          grant usage on schema cron to ${granter};
          grant ${granter} to current_user with set true;
          set role ${granter};
          ${SCANNER_SQL}
          reset role;
          rollback;`,
        encoding: "utf8",
      },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain("not granted: connect on this database");
    expect(run.stderr).toContain(
      "not granted: select on cron.job (jobid, jobname, schedule, command, active)",
    );
    expect(run.stderr).not.toMatch(/NOTICE: {2}granted:/);
    expect(
      psql(`select count(*) from pg_roles where rolname in ('${granter}', '${ROLE}');`).trim(),
    ).toBe("0");
  });
});
