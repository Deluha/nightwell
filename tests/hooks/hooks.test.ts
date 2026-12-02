import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

const hooks = path.resolve(import.meta.dirname, "../../.claude/hooks");
const stopHook = path.join(hooks, "stop-check.js");
const lintHook = path.join(hooks, "post-edit-lint.js");

type CapLines = (text: string, max?: number) => string;
const { capLines } = (await import(path.join(hooks, "output.js"))) as { capLines: CapLines };

const lines = (count: number): string =>
  Array.from({ length: count }, (_, i) => `line ${String(i)}`).join("\n");

const runHook = (hook: string, input: string, env: Record<string, string | undefined> = {}) =>
  spawnSync(process.execPath, [hook], { input, env: { ...process.env, ...env }, encoding: "utf8" });

test("capLines leaves short text and exactly 60 lines unchanged", () => {
  expect(capLines("a\nb\n")).toBe("a\nb\n");
  expect(capLines(lines(60))).toBe(lines(60));
  expect(capLines(`${lines(60)}\n`)).toBe(`${lines(60)}\n`);
});

test("capLines cuts a long text and names the omitted lines", () => {
  const out = capLines(lines(100)).split("\n");
  expect(out).toHaveLength(61);
  expect(out[60]).toContain("40 more line(s) omitted");
});

test("stop-check exits 0 when a stop hook is already active or the input is malformed", () => {
  expect(runHook(stopHook, '{"stop_hook_active":true}').status).toBe(0);
  expect(runHook(stopHook, "not json").status).toBe(0);
});

test("stop-check exits 0 when there is nothing to check", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hooks-"));
  try {
    expect(runHook(stopHook, "{}", { CLAUDE_PROJECT_DIR: dir }).status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-edit-lint exits 0 on malformed input and on a path outside the root", () => {
  expect(runHook(lintHook, "not json").status).toBe(0);
  const input = JSON.stringify({ tool_input: { file_path: "/etc/hostname" } });
  expect(runHook(lintHook, input).status).toBe(0);
});
