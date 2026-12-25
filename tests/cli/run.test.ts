import { expect, test } from "vitest";
import { supportsNode } from "../../bin/node-range.js";
import { COMMAND_FLAGS, COMMANDS, UNKNOWN_COMMAND, type Command } from "../../src/cli/args.ts";
import { EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import { DEADLINE_DEFAULT_MS } from "../../src/collect/statements.ts";
import { toolVersion } from "../../src/tool-version.ts";
import { capture } from "./harness.ts";

test("prints the version on standard output", async () => {
  expect(await capture(["--version"])).toEqual({
    code: EXIT_OK,
    out: `${toolVersion()}\n`,
    err: "",
  });
});

test("prints help with no arguments, with --help and with a command and --help", async () => {
  const bare = await capture([]);
  expect(bare).toMatchObject({ code: EXIT_OK, err: "" });
  expect(bare.out).toMatch(/^Usage: nightwell <command>/);
  expect((await capture(["-h"])).out).toBe(bare.out);
});

test("prints the help of one command with --help", async () => {
  const audit = await capture(["audit", "--help"]);
  expect(audit).toMatchObject({ code: EXIT_OK, err: "" });
  expect(audit.out).toMatch(/^Usage: nightwell audit \[options\]/);
  for (const text of [
    "--snapshot <file>",
    "--format <form>",
    "--color",
    "--no-color",
    "Examples:",
  ]) {
    expect(audit.out).toContain(text);
  }
  expect(audit.out).not.toContain("nightwell snapshot");

  const snapshot = await capture(["snapshot", "-h"]);
  expect(snapshot.out).toMatch(/^Usage: nightwell snapshot --out <file>/);
  expect(snapshot.out).toContain("--force");
  expect(snapshot.out).not.toContain("--format");
  expect(snapshot.out).not.toContain("--label");

  const render = await capture(["render", "--help"]);
  expect(render.out).toMatch(/^Usage: nightwell render <report.json>/);
  expect(render.out).toContain("--allow-gaps");
  expect(render.out).not.toContain("--db");
  expect(render.out).toContain("Exit codes:");
  expect((await capture(["render", "--help", "--bogus"])).code).toBe(EXIT_USAGE);
});

test("the help lists each command with an example, the exit codes and the default deadline", async () => {
  const { out } = await capture(["--help"]);
  for (const text of [
    "nightwell audit\n",
    "nightwell snapshot --db - --out",
    "nightwell audit --snapshot",
    "--allow-gaps",
    "nightwell render report.json",
    "env:NIGHTWELL_DATABASE_URL",
    `(default ${DEADLINE_DEFAULT_MS / 1000})`,
    "Exit codes:",
  ]) {
    expect(out).toContain(text);
  }
});

// Shared wording that names a flag these commands reject: the exit codes block (--allow-gaps) and the
// description of --format (--out).
const FOREIGN_FLAGS: Partial<Record<Command, readonly string[]>> = {
  rules: ["--allow-gaps", "--out"],
  reads: ["--allow-gaps", "--out"],
};

test.each(COMMANDS)("the help of %s names no other command's flag", async (command) => {
  const { out } = await capture([command, "--help"]);
  const accepted = ["help", ...COMMAND_FLAGS[command]].map((flag) => `--${flag}`);
  const named = new Set(out.match(/--[a-z]+(-[a-z]+)*/g));
  const foreign = [...named].filter((flag) => !accepted.includes(flag)).sort();
  expect(foreign).toEqual(FOREIGN_FLAGS[command] ?? []);
});

test("rejects an unknown command, flag or extra argument with the usage exit code", async () => {
  for (const argv of [
    ["--nope"],
    ["-x"],
    ["frobnicate"],
    ["audit", "extra"],
    ["audit", "--out"],
    ["snapshot", "--label", "x", "--out", "f"],
    ["snapshot", "--snapshot", "f", "--out", "g"],
    ["snapshot"],
  ]) {
    const result = await capture(argv);
    expect(result, argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err.startsWith("nightwell: ")).toBe(true);
    expect(result.err).toContain("Run 'nightwell --help' for usage.");
  }
  expect((await capture(["audit", "--timeout", "-1"])).err).toContain(
    "Option '--timeout' argument is ambiguous.\n",
  );
  expect((await capture(["frobnicate"])).err).toContain(UNKNOWN_COMMAND);
  expect((await capture(["snapshot", "--label", "x", "--out", "f"])).err).toContain(
    "--label is not accepted by 'snapshot'",
  );
});

test("a hostile argument is encoded before it is printed", async () => {
  const { err } = await capture(["render", "\u001b[31mred"]);
  expect(err).toContain("\\x1b[31mred");
  expect(err).not.toContain("\u001b");
});

test("--db and --snapshot together are a usage error", async () => {
  const result = await capture(["audit", "--db", "env:X", "--snapshot", "f"]);
  expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
  expect(result.err).toContain("--db and --snapshot cannot be used together");
});

test.each([
  [["--exposed-schemas", ""], "--exposed-schemas"],
  [["--exposed-schemas", "a,,b"], "--exposed-schemas"],
  [["--exposed-schemas", "a;drop"], "--exposed-schemas"],
  [["--exposed-schemas", "1a"], "--exposed-schemas"],
  [["--label", "x".repeat(201)], "--label"],
  [["--label", "a\nb"], "--label"],
  [["--timeout", "0"], "--timeout"],
  [["--timeout=-1"], "--timeout"],
  [["--timeout", "1e3"], "--timeout"],
  [["--timeout", "abc"], "--timeout"],
  [["--timeout", "86401"], "--timeout"],
])("a bad value %j is a usage error naming %s", async (flags, name) => {
  const result = await capture(["audit", ...flags]);
  expect(result.code).toBe(EXIT_USAGE);
  expect(result.err).toContain(`The flag ${name} takes`);
});

test("the binary's Node range check follows engines.node", () => {
  const range = "^22.18.0 || ^24.11.0 || ^26.0.0";
  expect(["22.18.0", "22.23.5", "24.11.0", "26.3.1"].map((v) => supportsNode(range, v))).toEqual([
    true,
    true,
    true,
    true,
  ]);
  expect(
    ["20.19.0", "22.17.9", "23.1.0", "24.10.9", "27.0.0"].some((v) => supportsNode(range, v)),
  ).toBe(false);
});
