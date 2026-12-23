import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseReport } from "../../src/index.ts";
import { capture, completeSnapshot, fakeCollector, tempDir } from "./harness.ts";

function project(files: Record<string, string>): string {
  const root = tempDir();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const WHOLE = { "a.js": "a();" };
const BROKEN = { "a.js": "a();", "b.js": "const = 1;" };

describe("audit scans the working directory", () => {
  test("says no ties are counted and no rule checks the code, never zero counts", async () => {
    const result = await capture(["audit"], { cwd: project(WHOLE), outIsTty: true });
    expect(result).toMatchObject({ code: 0, err: "" });
    const text = result.out.replaceAll("\n", " ");
    expect(text).toContain("No ties are counted or listed: the database was not scanned, and code");
    expect(text).toContain("read but not yet checked by any rule");
    expect(result.out).toContain("Code      files: 1 parsed, 0 skipped, 0 failed");
    expect(result.out).toContain("ignored: 0 by default, 0 by .gitignore, 0 by the configuration");
    expect(result.out).toContain("Coverage gaps: none");
    expect(result.out).toContain("Next: nightwell audit --db ");
    expect(result.out).not.toContain("Ties by area");
  });

  test("a gap exits 4, is listed, and --allow-gaps accepts it", async () => {
    const cwd = project(BROKEN);
    const result = await capture(["audit", "--format", "terminal"], { cwd });
    expect(result.code).toBe(4);
    expect(result.out).toContain("parse-failed  rows 1  syntax error: b.js:1:7");
    expect(result.err).toContain("coverage is incomplete");
    expect((await capture(["audit", "--allow-gaps"], { cwd })).code).toBe(0);
  });

  test("joins a database scan's report, which parses back and renders again", async () => {
    const cwd = project(BROKEN);
    const collector = fakeCollector(completeSnapshot());
    const result = await capture(["audit", "--format", "json", "--verbose"], {
      cwd,
      env: { NIGHTWELL_DATABASE_URL: "postgres://localhost/db" },
      api: collector.api,
    });
    expect(result.code).toBe(4);
    expect(result.err).toContain("code scan done, 1 files parsed, 1 failed, 0 skipped\n");
    const report = parseReport(result.out);
    expect(report.inputs).toMatchObject({ database: "scanned", code: "incomplete" });
    expect(report.code?.files).toEqual({ parsed: 1, skipped: 0, failed: 1 });
    expect(report.coverage).toContainEqual({
      query: "code-files",
      status: "parse-failed",
      rows: 1,
      detail: "syntax error: b.js:1:7",
    });
    const saved = join(tempDir(), "report.json");
    writeFileSync(saved, result.out);
    const rendered = await capture(["render", saved, "--format", "terminal"]);
    expect(rendered.code).toBe(4);
    expect(rendered.out).toContain("Ties by area");
    expect(rendered.out).toContain("Code      files: 1 parsed, 0 skipped, 1 failed");
  });

  test("takes the configuration's ignore patterns", async () => {
    const cwd = project({
      ...BROKEN,
      "nightwell.config.json": JSON.stringify({ schema_version: 1, ignore: ["b.js"] }),
    });
    const result = await capture(["audit", "--format", "json"], { cwd });
    expect(result.code).toBe(0);
    expect(parseReport(result.out).code?.ignored[2]).toEqual({ source: "config", skipped: 1 });
  });

  test.each([
    ["above the scan root", "", "apps/web", [], ["apps/web/b.js"]],
    ["at the scan root", "apps/web", "apps/web", [], ["b.js"]],
    ["inside it", "apps/web", "", ["--config", "apps/web/nightwell.config.json"], ["/b.js"]],
    ["above that names the run directory", "", "apps/web", [], ["apps/", "b.js"]],
  ])(
    "reads ignore patterns from the directory of a configuration file %s",
    async (_, at, cwd, args, ignore) => {
      const root = project({
        ".git/HEAD": "",
        "apps/web/a.js": "a();",
        "apps/web/b.js": "const = 1;",
        [join(at, "nightwell.config.json")]: JSON.stringify({ schema_version: 1, ignore }),
      });
      const result = await capture(["audit", "--format", "json", ...args], {
        cwd: join(root, cwd),
      });
      expect(result.code).toBe(0);
      expect(parseReport(result.out).code?.ignored[2]).toEqual({ source: "config", skipped: 1 });
    },
  );

  test("applies no pattern of a configuration file outside the scan root", async () => {
    const elsewhere = project({
      "nightwell.config.json": JSON.stringify({ schema_version: 1, ignore: ["b.js"] }),
    });
    const config = join(elsewhere, "nightwell.config.json");
    const result = await capture(["audit", "--format", "json", "--config", config], {
      cwd: project(BROKEN),
    });
    expect(result.code).toBe(4);
    expect(parseReport(result.out).code?.ignored[2]).toEqual({ source: "config", skipped: 0 });
  });

  test("leaves the report of a directory with no code as it was", async () => {
    const result = await capture(["audit", "--format", "json"], { cwd: tempDir() });
    const report = parseReport(result.out);
    expect([result.code, report.code, report.inputs.code]).toEqual([0, null, "not-provided"]);
  });

  test.skipIf(process.platform === "win32")("encodes a hostile file name", async () => {
    const cwd = project({ "\u001b[2J\u202e.js": "const = 1;" });
    const result = await capture(["audit", "--allow-gaps", "--format", "terminal"], { cwd });
    expect(result.out).toContain("syntax error: ");
    expect(result.out).not.toContain("\u001b");
    expect(result.out).not.toContain("\u202e");
  });

  test("an aborted run stops with the cancelled message", async () => {
    const result = await capture(["audit"], { cwd: project(WHOLE), signal: AbortSignal.abort() });
    expect(result).toEqual({ code: 3, out: "", err: "nightwell: The scan was cancelled.\n" });
  });
});
