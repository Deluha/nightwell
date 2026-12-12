import { expect, test, vi } from "vitest";
import { analyze, type RulePack } from "../../src/index.ts";
import { emptySnapshot, NO_DIGEST } from "../engine/build.ts";

vi.mock("../../src/engine/run.ts", () => ({ runRules: () => ({ findings: [], capped: true }) }));

test("a closure cut at its cap is a coverage entry and makes the input incomplete", () => {
  const pack: RulePack = {
    manifest: {
      schema_version: 1,
      pack_version: "0.1.0",
      pack_format_version: 1,
      verified_against: { cli: "1", images: [], sdk: [] },
      platform: {
        connection: { password_placeholders: [], platform_hosts: [], hints: [] },
        managed_schemas: [],
        tooling_schemas: [],
        signature: { schemas: [], roles: [] },
        exposed_schemas_default: [],
        exposed_schemas_setting: "s",
        hosted_reference: "none",
      },
      files: [],
      changelog: [],
    },
    rules: [],
    digest: NO_DIGEST,
    external: [],
  };
  const report = analyze(emptySnapshot(), pack);
  expect(report.coverage).toEqual([
    { query: "closure", status: "limit-exceeded", rows: 0, detail: null },
  ]);
  expect(report.inputs.database).toBe("incomplete");
});
