import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { format, resolveConfig } from "prettier";
import { describe, expect, test } from "vitest";
import { FIXTURE_DIR, loadCodeReport } from "../../scripts/lib/variants.ts";
import { loadRulePack, parseReport, parseSnapshot, render } from "../../src/index.ts";
import { capture } from "../cli/harness.ts";
import { PRIMARY_MAJOR, SNAPSHOT_VARIANTS } from "../snapshots/paths.ts";
import { expectGolden } from "./golden.ts";
import { primaryReport } from "./primary.ts";

const GOLDEN_DIR = "tests/golden";
const SNAPSHOT_DIR = "tests/snapshots";
const FIXED_CREATED_AT = "2026-01-01T00:00:00.000Z";

function validator(name: string): (value: unknown) => string {
  const schema = JSON.parse(readFileSync(`schema/${name}.schema.json`, "utf8")) as object;
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
  return (value) => (validate(value) ? "" : JSON.stringify(validate.errors));
}
const reportErrors = validator("report");
const snapshotErrors = validator("snapshot");

const filesEnding = (dir: string, ending: string): string[] =>
  readdirSync(dir)
    .filter((file) => file.endsWith(ending))
    .map((file) => `${dir}/${file}`);

describe("the JSON report of the primary snapshot", () => {
  test("matches its golden file, with a fixed label and creation time", async () => {
    const path = `${GOLDEN_DIR}/report-primary.json`;
    const report = { ...primaryReport(), label: "local", created_at: FIXED_CREATED_AT };
    // Laid out as `prettier --check .` expects (as the primary snapshot is); the content is unchanged.
    const config = await resolveConfig(path);
    expectGolden(path, await format(render(report, "json"), { ...config, parser: "json" }));
  });

  test("joined with the fixture's code, matches its golden file", { timeout: 60_000 }, async () => {
    const path = `${GOLDEN_DIR}/report-primary-code.json`;
    const joined = (await loadCodeReport(loadRulePack())).report;
    const report = { ...joined, label: "local", created_at: FIXED_CREATED_AT };
    const config = await resolveConfig(path);
    expectGolden(path, await format(render(report, "json"), { ...config, parser: "json" }));
  });
});

describe("the report the goldens are made from", () => {
  // Without a database the creation time is the time of the run, so it alone is made equal.
  test.each([
    ["of the code alone", false],
    ["joined with the primary snapshot", true],
  ])("is the one `audit` prints, %s", { timeout: 120_000 }, async (_, withDatabase) => {
    const snapshot = resolve(SNAPSHOT_VARIANTS[PRIMARY_MAJOR].snapshot);
    const args = withDatabase ? ["--snapshot", snapshot] : [];
    const run = await capture(["audit", "--format", "json", ...args], {
      cwd: resolve(FIXTURE_DIR),
    });
    const built = (await loadCodeReport(loadRulePack(), withDatabase)).report;
    const printed = parseReport(run.out);
    expect(printed.inputs.code).not.toBe("not-provided");
    expect(run.out).toBe(render({ ...built, created_at: printed.created_at }, "json"));
  });
});

describe("committed files against the schemas (ajv 2020, strict)", () => {
  test("every JSON golden is a valid report that the parser accepts", () => {
    const goldens = filesEnding(GOLDEN_DIR, ".json");
    expect(goldens.length).toBeGreaterThan(0);
    for (const path of goldens) {
      const text = readFileSync(path, "utf8");
      expect(reportErrors(JSON.parse(text)), path).toBe("");
      expect(parseReport(text), path).toBeDefined();
    }
  });

  test("every committed snapshot is a valid snapshot that the parser accepts", () => {
    const snapshots = filesEnding(SNAPSHOT_DIR, ".json").filter(
      (path) => !path.endsWith(".provenance.json"),
    );
    expect(snapshots.length).toBeGreaterThan(0);
    for (const path of snapshots) {
      const text = readFileSync(path, "utf8");
      expect(snapshotErrors(JSON.parse(text)), path).toBe("");
      expect(parseSnapshot(text), path).toBeDefined();
    }
  });
});
