// Runs the three fast checkers once when the session tries to stop with uncommitted
// work, and hands their failures back (exit code 2 gives standard error to the model).
// It fails open: a crash, a timeout or an unreadable input never blocks the stop.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  if (status.status !== 0 || status.stdout.trim() === "") process.exit(0);

  const failed = [];
  const output = [];
  for (const name of CHECKERS) {
    const run = spawnSync(process.execPath, [`scripts/${name}.ts`], {
      cwd: root,
      encoding: "utf8",
      timeout: 20000,
    });
    if (run.status === 1) {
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
