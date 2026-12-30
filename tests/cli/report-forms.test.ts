// `audit` and `render` in the HTML and Markdown forms, and who does not take them.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";
import { capture, tempDir } from "./harness.ts";

const FIXTURE = resolve(SNAPSHOT_PATH);
const NOW = (): Date => new Date("2026-12-02T00:00:00.000Z");
const FORMS = [
  ["html", /^<!doctype html>\n/],
  ["markdown", /^# Nightwell report\n/],
] as const;

describe.each(FORMS)("the %s form", (format, start) => {
  test("is written by audit and by render, to standard output or a file", async () => {
    const cwd = tempDir();
    const audit = ["audit", "--snapshot", FIXTURE];
    const shown = await capture([...audit, "--format", format], { cwd, now: NOW });
    expect(shown.code).toBe(EXIT_OK);
    expect(shown.out).toMatch(start);

    const file = join(cwd, "report.out");
    const written = await capture([...audit, "--format", format, "--out", file], {
      cwd,
      now: NOW,
    });
    expect(written).toMatchObject({ code: EXIT_OK, out: "" });
    expect(readFileSync(file, "utf8")).toBe(shown.out);

    const report = join(cwd, "report.json");
    await capture([...audit, "--format", "json", "--out", report], { cwd, now: NOW });
    const rendered = await capture(["render", report, "--format", format], { cwd });
    expect(rendered.code).toBe(EXIT_OK);
    expect(rendered.out).toBe(shown.out);
  }, 60_000);

  test("is chosen by the configuration file for audit, and by no listing or plan", async () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "nightwell.config.json"),
      JSON.stringify({ schema_version: 1, format }),
    );
    const audit = await capture(["audit", "--snapshot", FIXTURE], { cwd, now: NOW });
    expect(audit.out).toMatch(start);
    for (const argv of [["rules", "list"], ["reads"]]) {
      const listing = await capture(argv, { cwd });
      expect(listing.code).toBe(EXIT_OK);
      expect(() => JSON.parse(listing.out) as unknown).not.toThrow();
    }
    const plan = await capture(["plan", "--snapshot", FIXTURE], { cwd });
    expect(plan.out).toMatch(/^Nightwell plan · pack /);
  }, 60_000);
});

test("plan and the listings refuse the HTML form", async () => {
  for (const argv of [["plan"], ["rules", "list"], ["reads"]]) {
    const refused = await capture([...argv, "--format", "html"]);
    expect(refused).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(refused.err).toContain("The flag --format takes terminal");
  }
});
