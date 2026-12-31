// The pack's version stands in every form of a report, of a plan and of the gate.
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { loadRulePack } from "../../src/index.ts";
import { CHECK_FORMATS, OUTPUT_FORMATS, PLAN_FORMATS } from "../../src/model/enumerations.ts";
import { capture, tempDir } from "../cli/harness.ts";

const VERSION = "987.654.321";
const snapshot = fileURLToPath(new URL("../snapshots/fixture-pg17.json", import.meta.url));
const pack = loadRulePack();
pack.manifest.pack_version = VERSION;
const api = { loadRulePack: () => pack };

// Annotations are lines a CI host reads for what failed, not a report.
const CHECK_REPORTS = CHECK_FORMATS.filter((format) => format !== "annotations");

test.each([
  ...OUTPUT_FORMATS.map((format) => ["audit", format] as const),
  ...PLAN_FORMATS.map((format) => ["plan", format] as const),
  ...CHECK_REPORTS.map((format) => ["check", format] as const),
])("%s as %s names the pack's version", { timeout: 60_000 }, async (command, format) => {
  const cwd = tempDir();
  const argv = [command, "--snapshot", snapshot, "--format", format];
  if (command === "check") {
    await capture(["check", "--update-baseline", "--snapshot", snapshot], { api, cwd });
  }
  const result = await capture(argv, { api, cwd });
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain(VERSION);
});
