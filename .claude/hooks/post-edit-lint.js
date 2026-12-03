// Lints the file an edit just touched and feeds failures back to the session:
// exit code 2 hands standard error to the model.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { capLines } from "./output.js";

const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
let file;
try {
  file = JSON.parse(readFileSync(0, "utf8")).tool_input?.file_path;
} catch {
  process.exit(0);
}
if (typeof file !== "string") process.exit(0);

const relative = path.relative(root, path.resolve(root, file));
const inside = !relative.startsWith("..") && !path.isAbsolute(relative);
if (!inside || !existsSync(path.join(root, relative))) process.exit(0);

// A tool that is not installed is skipped (null), so the hook fails open.
const run = (script, args) => {
  const tool = path.join(root, "node_modules", script);
  if (!existsSync(tool)) return null;
  return spawnSync(process.execPath, [tool, ...args], { cwd: root, encoding: "utf8" });
};

const failures = [];
if (/\.(ts|js)$/.test(relative)) {
  const lint = run("eslint/bin/eslint.js", [relative]);
  // eslint prints findings on stdout and exits 1; its own crash exits 2, and only a node
  // load failure exits 1, with empty stdout.
  if (lint?.status === 1 && lint.stdout.trim() !== "") failures.push(lint.stdout);
}
if (/\.(ts|js|json|md|ya?ml)$/.test(relative)) {
  // --no-color keeps the tag plain when the environment forces colour.
  const format = run("prettier/bin/prettier.cjs", ["--check", "--no-color", relative]);
  // prettier 3 exits 1 on some crashes too (a missing plugin); an unformatted file prints
  // "[warn] <file>" while a crash prints "[error]", so require the warning line.
  if (format?.status === 1 && /^\[warn\] /m.test(format.stderr))
    failures.push(`${relative}: not formatted; run 'npm run format'`);
}

if (failures.length > 0) {
  process.stderr.write(`${capLines(failures.join("\n"))}\n`);
  process.exit(2);
}
