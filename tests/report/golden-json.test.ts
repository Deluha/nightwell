import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { format, resolveConfig } from "prettier";
import { describe, expect, test } from "vitest";
import { parseReport, parseSnapshot, render } from "../../src/index.ts";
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
