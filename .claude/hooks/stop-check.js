// Runs the three fast checkers once when the session tries to stop with uncommitted
// work, and hands their failures back (exit code 2 gives standard error to the model).
// It fails open: a crash, a timeout or an unreadable input never blocks the stop.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { capLines } from "./output.js";

const CHECKERS = ["check-conventions", "check-guidance-integrity", "check-docs-sync"];

try {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    process.exit(0);
  }
  // Block at most once: the second stop goes through.
  if (input?.stop_hook_active === true) process.exit(0);

  const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  // Git exports these to hooks in a linked worktree; left set, they make any directory look like that repository.
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"])
    Reflect.deleteProperty(env, key);
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", env });
  if (status.status !== 0 || status.stdout.trim() === "") process.exit(0);

  const failed = [];
  const output = [];
  for (const name of CHECKERS) {
    if (!existsSync(path.join(root, "scripts", `${name}.ts`))) continue;
    const run = spawnSync(process.execPath, [`scripts/${name}.ts`], {
      cwd: root,
      encoding: "utf8",
      timeout: 20000,
      env,
    });
    // A crash also exits 1 but prints no trailer, so only a reported finding counts.
    const trailer = new RegExp(`${name}: \\d+ problem\\(s\\)`);
    if (run.status === 1 && trailer.test(run.stderr)) {
      failed.push(name);
      output.push(`${run.stdout}${run.stderr}`.trimEnd());
    }
  }

  if (failed.length > 0) {
    const heading = `stop-check: ${failed.join(", ")} failed; fix or state why not, then stop again`;
    process.stderr.write(`${heading}\n${capLines(output.join("\n"))}\n`);
    process.exit(2);
  }
} catch {
  process.exit(0);
}
