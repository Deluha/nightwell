import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { EXIT_GAPS, EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import type { AuditReport } from "../../src/index.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";
import { capture, partialSnapshot, tempDir, fakeCollector } from "./harness.ts";

const FIXTURE = resolve(SNAPSHOT_PATH);
const ENV = { NIGHTWELL_DATABASE_URL: "postgresql://stand-in/db" };
const CODE = `import { createClient } from "@supabase/supabase-js";
const db = createClient(process.env.URL, process.env.KEY);
db.auth.signInWithPassword(credentials);
`;

const report = (text: string): AuditReport => JSON.parse(text) as AuditReport;
/** `created_at` is volatile and never compared. */
const stable = (text: string): AuditReport => ({ ...report(text), created_at: "" });

function project(): string {
  const root = tempDir();
  writeFileSync(join(root, "a.ts"), CODE);
  return root;
}

describe("plan", () => {
  test("has a help of its own", async () => {
    const help = await capture(["plan", "--help"]);
    expect(help).toMatchObject({ code: EXIT_OK, err: "" });
    expect(help.out).toMatch(/^Usage: nightwell plan \[directory\] \[options\]/);
    for (const text of ["--no-shims", "markdown (a checklist)", "--snapshot <file>", "Examples:"]) {
      expect(help.out).toContain(text);
    }
  });

  test("refuses an unknown format and a second argument, and listings take no markdown or HTML", async () => {
    const format = await capture(["plan", "--format", "html"]);
    expect(format).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(format.err).toContain("The flag --format takes terminal, json or markdown.");
    for (const argv of [
      ["rules", "list", "--format", "markdown"],
      ["rules", "explain", "db.vault.secret", "--format", "html"],
      ["reads", "--format", "html"],
    ]) {
      const listing = await capture(argv);
      expect(listing.code).toBe(EXIT_USAGE);
      expect(listing.err).toContain("The flag --format takes terminal or json.");
    }
    expect((await capture(["plan", "a", "b"])).code).toBe(EXIT_USAGE);
    expect((await capture(["audit", "--no-shims"])).code).toBe(EXIT_USAGE);
  });

  test("prints the terminal form by default, also into a pipe", async () => {
    const run = await capture(["plan", "--snapshot", FIXTURE]);
    expect(run.code).toBe(EXIT_OK);
    expect(run.out).toMatch(/^Nightwell plan · pack /);
    expect(run.out).toContain("\nLayer 1\n");
  });

  test("cuts a long list of the checklist unless --verbose", async () => {
    const args = ["plan", "--snapshot", FIXTURE, "--format", "markdown"];
    expect((await capture(args)).out).toContain("more not listed; --verbose lists all");
    expect((await capture([...args, "--verbose"])).out).not.toContain("more not listed");
  });

  test("gives audit's report as JSON, and another plan alone with --no-shims", async () => {
    const audit = await capture(["audit", "--snapshot", FIXTURE, "--format", "json"]);
    const plan = await capture(["plan", "--snapshot", FIXTURE, "--format", "json"]);
    expect(plan.code).toBe(audit.code);
    expect(stable(plan.out)).toEqual(stable(audit.out));
    const bare = await capture(["plan", "--snapshot", FIXTURE, "--format", "json", "--no-shims"]);
    const without = stable(bare.out);
    expect(without.plan?.shims_assumed).toBe(false);
    expect(without.plan?.steps.some((step) => step.id === "interim-shims")).toBe(false);
    expect({ ...without, plan: undefined }).toEqual({ ...stable(audit.out), plan: undefined });
  });

  test("says that without a database its steps are missing", async () => {
    const run = await capture(["plan", "--format", "markdown"]);
    expect(run.code).toBe(EXIT_OK);
    expect(run.out).toContain("- database: not scanned");
    expect(run.out).toContain("- code: not scanned");
    expect(run.out).toContain("steps triggered by database findings are missing from the plan");
    expect(run.out).toContain("steps triggered by code findings are missing from the plan");
  });

  test("plans from code alone", async () => {
    const run = await capture(["plan"], { cwd: project() });
    expect(run.code).toBe(EXIT_OK);
    expect(run.out).toContain("database: not scanned   code: scanned");
    expect(run.out).toContain("Move sign-in to it");
    expect(run.out).not.toContain("The code was not scanned");
  });

  test("exits as audit does on incomplete coverage", async () => {
    const setup = { env: ENV, api: fakeCollector(partialSnapshot()).api };
    const run = await capture(["plan"], setup);
    expect(run.code).toBe(EXIT_GAPS);
    expect(run.out).toContain("database: incomplete");
    expect(run.out).toContain("no-privilege");
    expect(run.err).toContain("coverage is incomplete");
    expect((await capture(["plan", "--allow-gaps"], setup)).code).toBe(EXIT_OK);
  });

  test("scans the directory it names, with that directory's configuration", async () => {
    const root = tempDir();
    const inner = join(root, "app");
    mkdirSync(inner);
    writeFileSync(join(inner, "a.ts"), CODE);
    writeFileSync(
      join(inner, "nightwell.config.json"),
      JSON.stringify({ schema_version: 1, label: "inner", format: "json" }),
    );
    const out = join(root, "plan.txt");
    const run = await capture(["plan", "app", "--out", out], { cwd: root });
    expect(run.code).toBe(EXIT_OK);
    // The configuration's format is audit's: the plan stays in the terminal form.
    const text = readFileSync(out, "utf8");
    expect(text).toContain("label: inner");
    expect(text).toContain("code: scanned");
    expect(existsSync(join(inner, "plan.txt"))).toBe(false);
  });

  test("refuses a directory that is none before any scan, without echoing it", async () => {
    const collector = fakeCollector();
    for (const given of ["absent-canary", FIXTURE]) {
      const run = await capture(["plan", given], { env: ENV, api: collector.api });
      expect(run).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(run.err).toContain("cannot be read as a directory");
      expect(run.err).not.toContain("canary");
    }
    expect(collector.calls).toHaveLength(0);
  });

  test("refuses an empty directory argument before any scan", async () => {
    const collector = fakeCollector();
    const run = await capture(["plan", ""], { env: ENV, api: collector.api });
    expect(run).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(run.err).toContain("The directory given to 'plan' is empty.");
    expect(collector.calls).toHaveLength(0);
  });

  test("says where --config is searched from when a directory is named", async () => {
    const help = (await capture(["plan", "--help"])).out.replaceAll(/\s+/g, " ");
    expect(help).toContain("for plan <directory> the search starts at that directory");
  });
});
