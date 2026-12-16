// Live: needs Docker, the started fixture and NIGHTWELL_LIVE=1. The proofs of what a scan does to the
// scanned database (R1): it changes nothing, sends only the fixed statement set, and calls neither the
// shadowing objects nor the canary functions. One full `audit` runs as a login role of its own, with
// statement logging and function tracking switched on for that role only; the role is always dropped.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parseReport } from "../../src/index.ts";
import { loadQueries } from "../../src/collect/queries.ts";
import { FIXED_STATEMENTS, ROLLBACK_TO_SAVEPOINT } from "../../src/collect/statements.ts";
import type { AuditReport } from "../../src/index.ts";
import { capture } from "../cli/harness.ts";
import {
  LIVE,
  adminSql,
  catalogFingerprint,
  createScanRole,
  dropRole,
  dropStaleRoles,
  serverLog,
  sleep,
  urlFor,
  type LogRecord,
  type TestRole,
} from "./live.ts";

const PREFIX = "nw_proof_scan_";
// The shadowing objects' bodies and the canary function raise an error that names them.
const CANARY_FUNCTIONS = `(schemaname, funcname) in
  (('public', 'now'), ('public', 'canary_text_equals'), ('app_private', 'canary_policy_check'))`;
const whole = (text: string): string => text.replace(/\s+/g, "");

async function canaryCalls(): Promise<number> {
  return Number(
    await adminSql(
      `select coalesce(sum(calls), 0) from pg_stat_user_functions where ${CANARY_FUNCTIONS};`,
    ),
  );
}

describe.skipIf(!LIVE)("a scan of the fixture", () => {
  let role: TestRole | undefined;
  let report: AuditReport;
  let before = "";
  let after = "";
  let callsBefore = 0;
  let callsAfter = 0;
  let logged: LogRecord[] = [];

  beforeAll(async () => {
    await dropStaleRoles(PREFIX);
    role = await createScanRole(PREFIX, { log_statement: "all", track_functions: "all" });
    callsBefore = await canaryCalls();
    before = await catalogFingerprint();
    const since = new Date(Date.now() - 2000);

    const audited = await capture(
      ["audit", "--db", "env:NIGHTWELL_PROOF_DATABASE_URL", "--format", "json"],
      {
        env: { NIGHTWELL_PROOF_DATABASE_URL: urlFor(role.name, role.password) },
      },
    );
    expect(audited.code).toBe(0);
    // The only thing on standard error is the posture warning, when the role holds more than a scan needs.
    expect(audited.err).toMatch(/^(nightwell: warning: The connecting role [^\n]*\n)?$/);
    report = parseReport(audited.out);

    after = await catalogFingerprint();
    // The server writes the log and the statistics as the session ends.
    for (let wait = 0; wait < 50; wait++) {
      logged = (await serverLog(since)).filter((record) => record.user === role?.name);
      if (logged.some((record) => /: ROLLBACK$/.test(record.message))) break;
      await sleep(200);
    }
    await sleep(1500);
    callsAfter = await canaryCalls();
  }, 180_000);

  afterAll(async () => {
    if (role !== undefined) await dropRole(role);
  }, 60_000);

  test("leaves the catalogs unchanged: the schema-only dump is identical before and after", () => {
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(after).toBe(before);
  });

  test("sends exactly the fixed statement set and the shipped queries: the server's statement log", () => {
    const allowed = new Map<string, string>();
    for (const statement of FIXED_STATEMENTS) allowed.set(whole(statement), statement);
    for (const query of loadQueries()) allowed.set(whole(query.sql), query.name);

    const statements = logged
      .filter((record) => record.level === "LOG")
      .map((record) => /^(?:statement|execute [^:]*): ([\s\S]*)$/.exec(record.message)?.[1])
      .filter((text): text is string => text !== undefined);
    expect(statements.length).toBeGreaterThan(0);

    const unexpected = statements.filter((text) => !allowed.has(whole(text)));
    expect(unexpected.map((text) => text.slice(0, 60))).toEqual([]);

    const seen = new Set(statements.map((text) => allowed.get(whole(text))));
    // Every fixed statement of a complete PostgreSQL 17 scan was sent but the rollback to a savepoint,
    // which only a failed page needs; and no query file was left out or added.
    for (const statement of FIXED_STATEMENTS) {
      if (statement !== ROLLBACK_TO_SAVEPOINT) expect(seen.has(statement), statement).toBe(true);
    }
    const ran = report.coverage
      .filter((entry) => entry.status === "complete" || entry.status === "limit-exceeded")
      .map((entry) => entry.query);
    // The pre-check is sent for the queries that need it and has no coverage entry of its own.
    ran.push("relation-check");
    const queriesSeen = loadQueries()
      .map((query) => query.name)
      .filter((name) => seen.has(name));
    expect(queriesSeen.sort()).toEqual(ran.sort());
  });

  test("completes with every query complete, which proves no shadowing or canary function was called", () => {
    expect(report.inputs.database).toBe("scanned");
    expect(report.coverage.filter((entry) => entry.status !== "complete")).toEqual([]);
  });

  test("calls neither the shadowing objects nor the canary functions: the function statistics", async () => {
    expect(callsBefore).toBe(0);
    expect(callsAfter).toBe(callsBefore);
    // The statistics view does show a call made with tracking on, so an empty result means no call.
    const seen = await adminSql(`set track_functions = 'all';
      select public.hostile_text() is not null;
      select 'tracked';`);
    expect(seen).toContain("tracked");
    await sleep(1500);
    expect(
      Number(
        await adminSql(
          "select coalesce(sum(calls), 0) from pg_stat_user_functions where schemaname = 'public' and funcname = 'hostile_text';",
        ),
      ),
    ).toBeGreaterThanOrEqual(1);
  });
});
