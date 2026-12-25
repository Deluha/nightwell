import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { parseReport } from "../../src/index.ts";
import { capture, completeSnapshot, fakeCollector, partialSnapshot, tempDir } from "./harness.ts";

vi.setConfig({ testTimeout: 30_000 });

const CODE = { "a.js": "a();", "b.js": "const = 1;" };
const INVALID_CONFIG = { "supabase/config.toml": "[api\n" };

function project(files: Record<string, string>): string {
  const root = tempDir();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

/** The same run as JSON and as the terminal summary, without and with `--allow-gaps`. */
async function audit(files: Record<string, string>, database: "none" | "whole" | "gap") {
  const cwd = project(files);
  const setup = () => ({
    cwd,
    ...(database === "none"
      ? {}
      : {
          env: { NIGHTWELL_DATABASE_URL: "postgres://localhost/db" },
          api: fakeCollector(database === "gap" ? partialSnapshot() : completeSnapshot()).api,
        }),
  });
  const json = await capture(["audit", "--format", "json"], setup());
  const terminal = await capture(["audit", "--format", "terminal"], setup());
  const allowed = await capture(["audit", "--format", "json", "--allow-gaps"], setup());
  expect([terminal.code, allowed.code]).toEqual([json.code, 0]);
  const report = parseReport(json.out);
  return { report, code: json.code, text: terminal.out };
}

const CASES = (["none", "whole", "gap"] as const).flatMap((database) =>
  [false, true].flatMap((code) => [false, true].map((config) => [database, code, config] as const)),
);

describe("a coverage gap of any input", () => {
  test.each(CASES)(
    "is printed and exits 4: database %s, code %s, invalid configuration %s",
    async (database, code, config) => {
      const files = { ...(code ? CODE : {}), ...(config ? INVALID_CONFIG : {}) };
      const result = await audit(files, database);
      const gaps = result.report.coverage.filter((entry) => entry.status !== "complete");
      expect(gaps.length).toBe(Number(database === "gap") + Number(code) + Number(config));
      expect(result.code).toBe(gaps.length === 0 ? 0 : 4);
      for (const gap of gaps) {
        expect(result.text).toContain(`  ${gap.query}  ${gap.status}  rows ${gap.rows}`);
      }
    },
  );

  test("is printed when two forms of the configuration are all there is", async () => {
    const result = await audit(
      { "supabase/config.json": "{}", "supabase/config.jsonc": "{}" },
      "none",
    );
    const gaps = result.report.coverage.filter((entry) => entry.status !== "complete");
    expect([result.code, result.report.code, gaps.length > 0]).toEqual([4, null, true]);
    for (const gap of gaps) {
      expect(result.text).toContain(`  ${gap.query}  ${gap.status}  rows ${gap.rows}`);
    }
  });
});

describe("a report made without a database", () => {
  test("holds the rules and findings of the code and of the configuration", async () => {
    const { report, code } = await audit(
      {
        "a.js":
          'import { createClient } from "@supabase/supabase-js";\n' +
          'createClient("https://example.supabase.co", "k").from("t").select();\n',
        "supabase/config.toml": "[storage.buckets.labels]\npublic = false\n",
      },
      "none",
    );
    expect(code).toBe(0);
    const inputs = new Set(report.findings.map((finding) => finding.location.input));
    expect([...inputs].sort()).toEqual(["code", "project-config"]);
    expect(report.rules.length).toBeGreaterThan(0);
  });

  test("lists a gap beside the findings of the code", async () => {
    const { report, code, text } = await audit(
      {
        "a.js":
          'import { createClient } from "@supabase/supabase-js";\n' +
          'createClient("https://example.supabase.co", "k").from("t").select();\n',
        "b.js": "const = 1;",
      },
      "none",
    );
    expect([code, report.findings.length > 0]).toEqual([4, true]);
    expect(text).toContain("  code-files  parse-failed  rows 1");
  });

  test("says of configuration findings alone that they come from the project's files", async () => {
    const { report, text } = await audit(
      { "supabase/config.toml": "[storage.buckets.labels]\npublic = false\n" },
      "none",
    );
    expect([report.code, report.findings.length > 0]).toEqual([null, true]);
    expect(text.replaceAll("\n", " ")).toContain(
      "so only ties found in the project's files are counted and listed.",
    );
  });

  test("lists the configuration's gap and exits 4", async () => {
    const { report, code } = await audit(INVALID_CONFIG, "none");
    expect(code).toBe(4);
    expect(report.inputs).toMatchObject({ code: "not-provided", "project-config": "incomplete" });
    expect(report.coverage.filter((entry) => entry.status !== "complete")).toHaveLength(1);
  });
});
