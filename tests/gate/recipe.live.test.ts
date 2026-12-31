// The recipe's own commands, read out of the document, against the throwaway local fixture: a
// baseline is made, the gate of a pull request passes, and a change that adds a tie fails it. Git is
// given no hook setting, and the database is only read.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { EXIT_GATE, EXIT_OK } from "../../src/cli/exit.ts";
import { capture, tempDir } from "../cli/harness.ts";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { LIVE } from "../proofs/live.ts";
import { argvOf, commandLines, step } from "./recipe.ts";

// Built from parts, so that no line of this file reads as a call of the client.
const PACKAGE = ["@supabase", "supabase-js"].join("/");
const NEW_CALL = `import { createClient } from "${PACKAGE}";
const client = createClient("http://localhost", "k");
export const read = () => client.from("added_table").select("id");
`;

// Without what a hook run in a linked worktree inherits: it would name that repository in place of `cwd`.
const GIT_ENV = {
  ...process.env,
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });

const commit = (cwd: string, message: string): void => {
  git(cwd, "add", "--all");
  git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "--message",
    message,
  );
};

describe.skipIf(!LIVE)("the recipe's commands on the fixture", { timeout: 600_000 }, () => {
  test("make a baseline, pass, and fail on an added tie", async () => {
    const dir = tempDir();
    const temp = tempDir();
    cpSync(resolve("fixture/app"), dir, { recursive: true });
    // The fixture's Dart package would leave the code input incomplete.
    rmSync(join(dir, "mobile"), { recursive: true });
    git(dir, "init", "--quiet", "--initial-branch=main");
    commit(dir, "project");

    const env = {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      NIGHTWELL_DATABASE_URL: FIXTURE_DATABASE_URL,
    };
    const vars = { RUNNER_TEMP: temp, BASE_REF: "main" };
    const run = async (name: string, extra: string[] = []) => {
      const lines = commandLines(step(name).run ?? "");
      expect(lines.length).toBeGreaterThan(0);
      const results = [];
      for (const line of lines) {
        results.push(await capture([...argvOf(line, vars), ...extra], { cwd: dir, env }));
      }
      return results;
    };
    const codes = async (name: string) => {
      const results = await run(name);
      return results.map((one) => one.code);
    };

    const written = await run("Write the reports");
    expect(
      written.map((one) => one.code),
      written.map((one) => one.err).join(""),
    ).toEqual([EXIT_OK, EXIT_OK]);
    expect(existsSync(join(temp, "nightwell-report.html"))).toBe(true);

    // The set-up's command, as the document gives it in its text.
    const made = await capture(
      ["check", "--update-baseline", "--db", "env:NIGHTWELL_DATABASE_URL"],
      { cwd: dir, env },
    );
    expect(made.code, made.err).toBe(EXIT_OK);
    commit(dir, "baseline");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");

    expect(await codes("Gate the push")).toEqual([EXIT_OK]);
    expect(await codes("Gate the pull request")).toEqual([EXIT_OK]);
    expect(await codes("Keep the result of the pull request as SARIF")).toEqual([EXIT_OK]);
    expect(existsSync(join(temp, "nightwell.sarif"))).toBe(true);

    git(dir, "checkout", "--quiet", "-b", "change");
    writeFileSync(join(dir, "web", "added.ts"), NEW_CALL);
    commit(dir, "a call");
    const [failed] = await run("Gate the pull request");
    expect(failed?.code, failed?.err).toBe(EXIT_GATE);
    expect(failed?.out).toContain("nightwell check fail");
    expect(failed?.out).toContain("web/added.ts");
  });
});
