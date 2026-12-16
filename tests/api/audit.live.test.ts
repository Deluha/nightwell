// Live: needs the started fixture database and NIGHTWELL_LIVE=1.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import {
  analyze,
  collectSnapshot,
  loadRulePack,
  parseReport,
  parseSnapshot,
  render,
} from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { capture, tempDir } from "../cli/harness.ts";

const validateReport = new Ajv2020({ strict: true, allErrors: true }).compile(
  JSON.parse(readFileSync("schema/report.schema.json", "utf8")) as object,
);

function expectSchemaValid(text: string): void {
  expect(validateReport(JSON.parse(text)), JSON.stringify(validateReport.errors)).toBe(true);
  expect(parseReport(text)).toBeDefined();
}

const withoutTime = <T extends { created_at: string }>(report: T): T => ({
  ...report,
  created_at: "",
});

describe.skipIf(process.env["NIGHTWELL_LIVE"] !== "1")("auditing the fixture", () => {
  test("a live audit and a snapshot audit of the same database have identical findings", async () => {
    const pack = loadRulePack();
    const snapshot = await collectSnapshot({ connectionString: FIXTURE_DATABASE_URL });
    const live = analyze(snapshot, pack);
    const replayed = analyze(parseSnapshot(canonicalJson(snapshot)), pack);

    expect(withoutTime(replayed)).toEqual(withoutTime(live));
    expect(live.created_at).toBe(snapshot.header.created_at);
    expect(live.inputs.database).toBe("scanned");
    expectSchemaValid(render(live, "json"));
  });

  test("the command line: snapshot, then audit --snapshot, equals audit --db", async () => {
    const dir = tempDir();
    const urlFile = join(dir, "db.url");
    writeFileSync(urlFile, `${FIXTURE_DATABASE_URL}\n`, { mode: 0o600 });
    const snapshotFile = join(dir, "catalog.json");
    const db = `file:${urlFile}`;

    const taken = await capture(["snapshot", "--db", db, "--out", snapshotFile]);
    expect(taken).toMatchObject({ code: 0, out: "" });

    const replayed = await capture(["audit", "--snapshot", snapshotFile]);
    const live = await capture(["audit", "--db", db]);
    expect(replayed.code).toBe(0);
    expect(live.code).toBe(0);
    // The fixture's owner role holds more than a scan needs: the live scan and the replay warn of it.
    for (const result of [live, replayed]) {
      expect(result.err).toMatch(/^nightwell: warning: The connecting role [^\n]*\n$/);
    }
    expect(replayed.err).toBe(live.err);
    expectSchemaValid(replayed.out);
    expectSchemaValid(live.out);
    expect(withoutTime(parseReport(replayed.out))).toEqual(withoutTime(parseReport(live.out)));
    for (const text of [taken.err, replayed.out, live.out, replayed.err, live.err]) {
      expect(text).not.toContain(FIXTURE_DATABASE_URL);
    }
  });
});
