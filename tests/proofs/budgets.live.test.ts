// Live: needs the started fixture and NIGHTWELL_LIVE=1. The proofs that the scan's limits and lock
// budgets hold: a lock it cannot get becomes a named gap, a schema change waits no longer than the
// scan, a killed client leaves no open transaction, and a large or hostile catalog is read within the
// deadline and the memory budget. Every catalog but the fixture's own is built in a scratch database of
// the fixture's cluster, which the proof creates for itself and always drops; the fixture is untouched.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { analyze, collectSnapshot, loadRulePack } from "../../src/index.ts";
import { CLIENT_NAME } from "../../src/collect/connection.ts";
import { DEADLINE_DEFAULT_MS, MAX_ROWS_PER_QUERY } from "../../src/collect/statements.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { MAX_INPUT_BYTES } from "../../src/collect/lexer.ts";
import { MAX_DOCUMENT_BYTES } from "../../src/model/parse.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import {
  adminSql,
  createScanRole,
  dropRole,
  dropStaleRoles,
  LIVE,
  sleep,
  urlFor,
  type TestRole,
} from "./live.ts";

const ROLE_PREFIX = "nwbudget_";
const DATABASE_PREFIX = "nightwell_budget_";
const HOLDER = "nw_budget_holder";
const GIB = 1024 ** 3;
const SETUP_TIMEOUT = 900_000;

/** A scan URL for the scratch database: the fixture's URL with another user, password and database. */
function scratchUrl(role: TestRole, database: string): string {
  const url = new URL(urlFor(role.name, role.password));
  url.pathname = `/${database}`;
  return url.toString();
}

async function dropStaleDatabases(): Promise<void> {
  const names = await adminSql(
    `select datname from pg_database where starts_with(datname, '${DATABASE_PREFIX}');`,
  );
  for (const name of names.split("\n").filter((line) => line !== "")) {
    await adminSql(`drop database if exists ${name} with (force);`);
  }
}

async function createScratch(): Promise<string> {
  const name = `${DATABASE_PREFIX}${randomBytes(4).toString("hex")}`;
  await adminSql(`create database ${name};`);
  return name;
}

interface Measured<T> {
  value: T;
  ms: number;
  rssGrowth: number;
  peakRss: number;
}

/** Runs a scan while sampling the process's resident memory every 100 ms. */
async function measure<T>(run: () => Promise<T>): Promise<Measured<T>> {
  const before = process.memoryUsage().rss;
  let peak = before;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 100);
  const start = Date.now();
  try {
    const value = await run();
    const peakRss = Math.max(peak, process.memoryUsage().rss);
    return { value, ms: Date.now() - start, rssGrowth: peakRss - before, peakRss };
  } finally {
    clearInterval(timer);
  }
}

const MIB = 2 ** 20;
/** Printed so that a flaky run can be compared with earlier ones. */
const report = (
  label: string,
  ms: number,
  memory?: { rssGrowth: number; peakRss: number },
): void => {
  const rss =
    memory === undefined
      ? ""
      : `, peak rss ${String(Math.round(memory.peakRss / MIB))} MiB, rss growth ${String(Math.round(memory.rssGrowth / MIB))} MiB`;
  console.info(`budget ${label}: ${String(ms)} ms${rss}`);
};

const entry = (snapshot: CatalogSnapshot, query: string) =>
  snapshot.coverage.find((candidate) => candidate.query === query);

async function waitFor(
  check: () => Promise<boolean>,
  limitMs: number,
  what: string,
): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > limitMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

describe.skipIf(!LIVE)("scan budgets", () => {
  let role: TestRole;

  beforeAll(async () => {
    await dropStaleRoles(ROLE_PREFIX);
    await dropStaleDatabases();
    role = await createScanRole(ROLE_PREFIX);
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await dropStaleDatabases();
    await dropRole(role);
  }, SETUP_TIMEOUT);

  describe("a generated catalog of 5,000 tables and 10,000 policies", () => {
    let database = "";
    let url = "";

    beforeAll(async () => {
      database = await createScratch();
      url = scratchUrl(role, database);
      // A table the scan reads outside the system catalogs, for the lock and schema-change proofs.
      await adminSql(
        `create schema cron authorization postgres;
         create table cron.job (jobid bigint, jobname text, schedule text, command text, active boolean);
         alter table cron.job owner to postgres;
         create schema app;`,
        database,
      );
      for (let from = 1; from <= 5000; from += 250) {
        await adminSql(
          `do $$ begin for i in ${String(from)}..${String(from + 249)} loop
             execute format('create table app.t%s (id int primary key, owner_id uuid)', i);
             execute format('alter table app.t%s enable row level security', i);
             execute format('create policy p1 on app.t%s for select using (owner_id is not null)', i);
             execute format('create policy p2 on app.t%s for insert with check (id > 0)', i);
           end loop; end $$;`,
          database,
        );
      }
    }, SETUP_TIMEOUT);

    test("is read within 60 s and 1 GiB of memory, complete for relations and policies", async () => {
      const { value, ms, rssGrowth, peakRss } = await measure(() =>
        collectSnapshot({ connectionString: url }),
      );
      report("generated catalog", ms, { rssGrowth, peakRss });
      expect(ms).toBeLessThan(60_000);
      expect(rssGrowth).toBeLessThan(GIB);
      expect(entry(value, "relations")).toMatchObject({ status: "complete" });
      expect(entry(value, "policies")).toMatchObject({ status: "complete" });
      expect(value.relations.filter((relation) => relation.schema === "app")).toHaveLength(5000);
      expect(value.policies.filter((policy) => policy.schema === "app")).toHaveLength(10_000);
    }, 180_000);

    test("a lock held exclusively becomes a named lock-timeout gap, not a wait", async () => {
      const holder = adminSql(
        `set application_name = '${HOLDER}';
         begin; lock table cron.job in access exclusive mode; select pg_sleep(100); commit;`,
        database,
      ).catch(() => "");
      try {
        await waitFor(
          async () =>
            (await adminSql(
              `select count(*) from pg_locks where relation = 'cron.job'::regclass
                 and mode = 'AccessExclusiveLock' and granted;`,
              database,
            )) === "1",
          30_000,
          "the lock holder",
        );
        const { value, ms, rssGrowth, peakRss } = await measure(() =>
          collectSnapshot({ connectionString: url }),
        );
        report("lock timeout", ms, { rssGrowth, peakRss });
        expect(ms).toBeLessThan(DEADLINE_DEFAULT_MS / 2);
        expect(entry(value, "cron-jobs")).toMatchObject({ status: "lock-timeout" });
        expect(entry(value, "relations")).toMatchObject({ status: "complete" });
      } finally {
        await adminSql(
          `select pg_terminate_backend(pid) from pg_stat_activity where application_name = '${HOLDER}';`,
        );
        await holder;
      }
    }, 180_000);

    test("a schema change during the scan finishes no later than the scan's end plus slack", async () => {
      const ended: { at: number | null } = { at: null };
      const scan = collectSnapshot({ connectionString: url }).finally(() => {
        ended.at = Date.now();
      });
      let ddl: Promise<number> | null = null;
      try {
        await waitFor(
          async () =>
            ended.at !== null ||
            (await adminSql(
              `select count(*) from pg_locks l join pg_stat_activity a on a.pid = l.pid
                 where l.relation = 'cron.job'::regclass and l.granted
                   and a.application_name = '${CLIENT_NAME}';`,
              database,
            )) !== "0",
          60_000,
          "the scan's lock on the relation",
        );
        expect(ended.at, "the scan ended before the schema change could start").toBeNull();
        const ddlStart = Date.now();
        ddl = adminSql(`alter table cron.job add column nw_probe int;`, database).then(() =>
          Date.now(),
        );
        await scan;
        const ddlEnd = await ddl;
        const finishedAfter = ddlEnd - (ended.at ?? ddlEnd);
        report("schema change waited", ddlEnd - ddlStart);
        console.info(`budget schema change: ended ${String(finishedAfter)} ms after the scan`);
        expect(finishedAfter).toBeLessThanOrEqual(5000);
        expect(ddlEnd - ddlStart).toBeLessThan(120_000);
      } finally {
        await scan.catch(() => undefined);
        await ddl?.catch(() => undefined);
        await adminSql(`alter table cron.job drop column if exists nw_probe;`, database);
      }
    }, 240_000);

    test("a client killed mid-scan leaves no open transaction", async () => {
      const dir = mkdtempSync(join(tmpdir(), "nightwell-budget-"));
      const urlFile = join(dir, "db.url");
      writeFileSync(urlFile, `${url}\n`, { mode: 0o600 });
      const open = `select count(*) from pg_stat_activity where application_name = '${CLIENT_NAME}'
        and datname = '${database}' and (xact_start is not null or state like 'idle in transaction%');`;
      const child = spawn(
        process.execPath,
        [
          "src/cli/main.ts",
          "snapshot",
          "--db",
          `file:${urlFile}`,
          "--out",
          join(dir, "catalog.json"),
        ],
        { stdio: "ignore" },
      );
      try {
        await waitFor(async () => (await adminSql(open)) !== "0", 60_000, "the scan's transaction");
        child.kill("SIGKILL");
        const killed = Date.now();
        await waitFor(async () => (await adminSql(open)) === "0", 10_000, "the session to end");
        report("killed client, session gone", Date.now() - killed);
      } finally {
        child.kill("SIGKILL");
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  describe("a hostile catalog", () => {
    let database = "";
    let url = "";

    beforeAll(async () => {
      database = await createScratch();
      url = scratchUrl(role, database);
      await adminSql(`create schema hw;`, database);
      // A function body of 100 MB, built on the server.
      await adminSql(
        `set check_function_bodies = off;
         do $$ begin execute 'create function hw.big_body() returns int language sql as '
           || quote_literal('select 1 /* ' || repeat('x', 100 * 1024 * 1024) || ' */'); end $$;`,
        database,
      );
      // A call cycle of 10,000 functions.
      for (let from = 0; from < 10_000; from += 1000) {
        await adminSql(
          `set check_function_bodies = off;
           do $$ begin for i in ${String(from)}..${String(from + 999)} loop
             execute format('create function hw.f_%s() returns int language sql as %L',
               i, format('select hw.f_%s()', (i + 1) % 10000));
           end loop; end $$;`,
          database,
        );
      }
      // A million comments: 10,000 tables of 100 columns, each column commented.
      for (let from = 1; from <= 10_000; from += 500) {
        await adminSql(
          `do $$ declare cols text := (select string_agg('c' || g || ' int', ', ') from generate_series(1, 100) g);
           begin for i in ${String(from)}..${String(from + 499)} loop
             execute format('create table hw.w%s (%s)', i, cols);
           end loop; end $$;`,
          database,
        );
      }
      await adminSql(
        `insert into pg_catalog.pg_description (objoid, classoid, objsubid, description)
           select a.attrelid, 'pg_catalog.pg_class'::regclass::oid, a.attnum, 'comment'
           from pg_catalog.pg_attribute a
           join pg_catalog.pg_class c on c.oid = a.attrelid
           join pg_catalog.pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'hw' and c.relkind = 'r' and a.attnum > 0;`,
        database,
      );
    }, SETUP_TIMEOUT);

    test("is read within the deadline and 1 GiB, the row and size limits named", async () => {
      const comments = Number(
        await adminSql(
          `select count(*) from pg_description d join pg_class c on c.oid = d.objoid
             join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'hw';`,
          database,
        ),
      );
      expect(comments).toBeGreaterThanOrEqual(1_000_000);
      const { value, ms, rssGrowth, peakRss } = await measure(() =>
        collectSnapshot({ connectionString: url }),
      );
      report("hostile catalog", ms, { rssGrowth, peakRss });
      expect(ms).toBeLessThan(DEADLINE_DEFAULT_MS);
      expect(rssGrowth).toBeLessThan(GIB);

      expect(entry(value, "comments")).toMatchObject({ status: "limit-exceeded" });
      // Two queries at the row cap hold more than a reader accepts: the cut is a named gap, not an error.
      expect(entry(value, "comments")?.detail).toContain("row limit");
      expect(entry(value, "comments")?.detail).toContain("left out at the snapshot size limit");
      expect(Buffer.byteLength(canonicalJson(value), "utf8")).toBeLessThanOrEqual(
        MAX_DOCUMENT_BYTES,
      );
      console.info(
        `budget coverage: ${JSON.stringify(value.coverage.filter((e) => e.status !== "complete" && e.status !== "relation-absent"))}`,
      );
      expect(entry(value, "comments")?.rows).toBeGreaterThanOrEqual(MAX_ROWS_PER_QUERY);
      expect(entry(value, "routines")).toMatchObject({ status: "limit-exceeded" });
      expect(entry(value, "routines")?.detail).toContain("over the size limit");
      // The oversized body is never sent: no routine holds it.
      expect(JSON.stringify(value.routines).length).toBeLessThan(50 * 1024 * 1024);

      const analysed = Date.now();
      const result = analyze(value, loadRulePack());
      console.info(`budget analyze: ${String(Date.now() - analysed)} ms`);
      // The gaps make the scan incomplete; the closure stays within its cap or says so.
      expect(result.inputs.database).toBe("incomplete");
      const closure = result.coverage.find((candidate) => candidate.query === "closure");
      expect(closure === undefined || closure.status === "limit-exceeded").toBe(true);
    }, 600_000);

    test("a role with many settings, each under the cap, is kept to the cap in total", async () => {
      const name = `${ROLE_PREFIX}settings_${randomBytes(4).toString("hex")}`;
      const each = 100_000;
      const count = 15; // 1.5 MB in all, over MAX_INPUT_BYTES, each setting well under it
      const bytesOf = (index: number): number =>
        `nw.s${String(index).padStart(2, "0")}=`.length + each;
      const other = `${ROLE_PREFIX}settings_${randomBytes(4).toString("hex")}`;
      expect(count * each).toBeGreaterThan(MAX_INPUT_BYTES);
      try {
        // pg_db_role_setting is cluster-wide: the roles are dropped below, and with them their settings.
        await adminSql(`create role ${name} nologin;`);
        await adminSql(
          `do $$ begin for i in 1..${String(count)} loop
             execute format('alter role ${name} set %I = %L', 'nw.s' || lpad(i::text, 2, '0'), repeat('x', ${String(each)}));
           end loop; end $$;`,
        );
        // A second role: one setting over the cap alone, beside small ones. The kept ones are the
        // small three; the snapshot lists a role's settings by name, so the query's setconfig order
        // (c, d, a, b) and size order (b, c, a) are not what is read back (a, b, c).
        await adminSql(`create role ${other} nologin;`);
        await adminSql(
          `alter role ${other} set nw.c_mid = '${"x".repeat(1_000)}';
           alter role ${other} set nw.d_huge = '${"x".repeat(MAX_INPUT_BYTES + 1)}';
           alter role ${other} set nw.a_big = '${"x".repeat(300_000)}';
           alter role ${other} set nw.b_small = 'y';`,
        );
        const { value } = await measure(() => collectSnapshot({ connectionString: url }));
        const kept = value.roles.find((candidate) => candidate.name === other)?.settings ?? [];
        expect(kept.map((setting) => setting.name)).toEqual(["nw.a_big", "nw.b_small", "nw.c_mid"]);
        const settings = value.roles.find((candidate) => candidate.name === name)?.settings ?? [];
        const total = settings.reduce((sum, _setting, at) => sum + bytesOf(at + 1), 0);
        console.info(
          `budget role settings: ${String(settings.length)} of ${String(count)} kept, ${String(total)} bytes, cap ${String(MAX_INPUT_BYTES)}`,
        );
        expect(settings.length).toBeGreaterThan(0);
        expect(settings.length).toBeLessThan(count);
        expect(total).toBeLessThanOrEqual(MAX_INPUT_BYTES);
        // Both roles' rows are flagged: the first only in total, the second by one setting alone.
        expect(entry(value, "role-settings")).toMatchObject({
          status: "limit-exceeded",
          detail: "2 over the size limit",
        });
      } finally {
        await adminSql(`drop role if exists ${name};`);
        await adminSql(`drop role if exists ${other};`);
      }
    }, 600_000);
  });
});
