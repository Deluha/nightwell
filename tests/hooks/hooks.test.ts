import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

const hooks = path.resolve(import.meta.dirname, "../../.claude/hooks");
const stopHook = path.join(hooks, "stop-check.js");
const lintHook = path.join(hooks, "post-edit-lint.js");

const { capLines, CHECKERS, GIT_VARS } = (await import(path.join(hooks, "output.js"))) as {
  capLines: (text: string) => string;
  CHECKERS: string[];
  GIT_VARS: string[];
};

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

// Stubs are plain scripts that are valid both as JavaScript and as type-stripped TypeScript.
const stubs = {
  finding: (name: string) =>
    `for (let i = 0; i < 100; i++) console.error("problem line " + i);\n` +
    `console.error("${name}: 100 problem(s)");\nprocess.exitCode = 1;\n`,
  crash: () => `throw new Error("boom");\n`,
  pass: () => `console.log("ok");\n`,
  // More than the default 1 MiB spawn buffer.
  huge: (name: string) =>
    `for (let i = 0; i < 16000; i++) console.error("x".repeat(100) + i);\n` +
    `console.error("${name}: 16000 problem(s)");\nprocess.exitCode = 1;\n`,
};

/** Runs `fn` in a fresh temp git repository (dirty unless `clean`), then removes it. */
const withRepo = (
  options: { stub?: keyof typeof stubs; clean?: boolean },
  fn: (dir: string) => void,
): void => {
  const dir = mkdtempSync(path.join(tmpdir(), "hooks-"));
  try {
    // A GIT_DIR inherited from the test run would make `git init` target the real repository.
    const env = { ...process.env };
    for (const key of GIT_VARS) Reflect.deleteProperty(env, key);
    spawnSync("git", ["init", "-q"], { cwd: dir, env });
    if (options.stub) {
      mkdirSync(path.join(dir, "scripts"));
      for (const name of CHECKERS) {
        writeFileSync(path.join(dir, "scripts", `${name}.ts`), stubs[options.stub](name));
      }
    }
    // An untracked file already makes `git status --porcelain` non-empty.
    if (!options.clean) writeFileSync(path.join(dir, "stray.txt"), "x\n");
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("stop-check blocks with a capped report on a finding, and only once", () => {
  withRepo({ stub: "finding" }, (dir) => {
    const run = runHook(stopHook, "{}", { CLAUDE_PROJECT_DIR: dir });
    expect(run.status).toBe(2);
    expect(run.stderr.trimEnd().split("\n").length).toBeLessThanOrEqual(62);
    expect(run.stderr).toContain("more line(s) omitted");
    const again = runHook(stopHook, '{"stop_hook_active":true}', { CLAUDE_PROJECT_DIR: dir });
    expect(again.status).toBe(0);
  });
});

test("stop-check fails open when every checker crashes or scripts/ is missing", () => {
  withRepo({ stub: "crash" }, (dir) => {
    expect(runHook(stopHook, "{}", { CLAUDE_PROJECT_DIR: dir }).status).toBe(0);
  });
  withRepo({}, (dir) => {
    expect(runHook(stopHook, "{}", { CLAUDE_PROJECT_DIR: dir }).status).toBe(0);
  });
});

test("stop-check passes when the checkers pass", () => {
  withRepo({ stub: "pass" }, (dir) => {
    expect(runHook(stopHook, "{}", { CLAUDE_PROJECT_DIR: dir }).status).toBe(0);
  });
});

test("stop-check blocks on output beyond the default 1 MiB spawn buffer", () => {
  withRepo({ stub: "huge" }, (dir) => {
    expect(runHook(stopHook, "{}", { CLAUDE_PROJECT_DIR: dir }).status).toBe(2);
  });
});

test("stop-check strips GIT_DIR: a clean repository passes while another one is dirty", () => {
  withRepo({ stub: "finding", clean: true }, (dir) => {
    // Hide the untracked stubs so this repository is clean.
    writeFileSync(path.join(dir, ".git", "info", "exclude"), "scripts/\n");
    withRepo({}, (other) => {
      const env = { CLAUDE_PROJECT_DIR: dir, GIT_DIR: path.join(other, ".git") };
      expect(runHook(stopHook, "{}", env).status).toBe(0);
    });
  });
});

/** Runs `fn` in a temp project whose node_modules holds the given tool stubs. */
const withTools = (
  tools: { eslint?: string; prettier?: string },
  fn: (run: () => ReturnType<typeof runHook>) => void,
): void => {
  withRepo({ clean: true }, (dir) => {
    const stubs = [
      ["eslint/bin/eslint.js", tools.eslint],
      ["prettier/bin/prettier.cjs", tools.prettier],
    ] as const;
    for (const [file, source] of stubs) {
      const target = path.join(dir, "node_modules", file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, source ?? "");
    }
    writeFileSync(path.join(dir, "a.ts"), "export {};\n");
    const input = JSON.stringify({ tool_input: { file_path: path.join(dir, "a.ts") } });
    fn(() => runHook(lintHook, input, { CLAUDE_PROJECT_DIR: dir }));
  });
};

test("post-edit-lint reports eslint findings, capped", () => {
  const eslint = `for (let i = 0; i < 100; i++) console.log("finding " + i);\nprocess.exitCode = 1;\n`;
  withTools({ eslint }, (run) => {
    const result = run();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("more line(s) omitted");
  });
});

test("post-edit-lint ignores an eslint exit 1 with empty stdout", () => {
  withTools({ eslint: "process.exitCode = 1;\n" }, (run) => {
    expect(run().status).toBe(0);
  });
});

test("post-edit-lint fails open when prettier crashes", () => {
  withTools({ prettier: `throw new Error("boom");\n` }, (run) => {
    expect(run().status).toBe(0);
  });
});

test("post-edit-lint reports a file prettier would reformat", () => {
  // Like prettier under a forced-colour environment: the tag is plain only with --no-color.
  const prettier =
    `const plain = process.argv.includes("--no-color");\n` +
    `console.error(plain ? "[warn] a.ts" : "[\\u001b[33mwarn\\u001b[39m] a.ts");\n` +
    `process.exitCode = 1;\n`;
  withTools({ prettier }, (run) => {
    const result = run();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("not formatted");
  });
});

test("post-edit-lint exits 0 when the tools are not installed", () => {
  withRepo({ clean: true }, (dir) => {
    for (const name of ["a.ts", "a.json"]) {
      writeFileSync(path.join(dir, name), "{}\n");
      const input = JSON.stringify({ tool_input: { file_path: path.join(dir, name) } });
      expect(runHook(lintHook, input, { CLAUDE_PROJECT_DIR: dir }).status).toBe(0);
    }
  });
});
