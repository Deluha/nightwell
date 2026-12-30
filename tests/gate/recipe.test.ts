import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { parseArguments } from "../../src/cli/args.ts";
import {
  argvOf,
  commandLines,
  everywhere,
  steps,
  workflow,
  yamlBlocks,
  type Step,
} from "./recipe.ts";

const ENV = { RUNNER_TEMP: "/tmp/runner", BASE_REF: "main" };

describe("the workflow of docs/ci-recipe.md", () => {
  test("runs on pull requests and the default branch with a read-only token and no secret", () => {
    const { on, permissions, jobs } = workflow();
    expect(Object.keys(on)).toEqual(["pull_request", "push"]);
    expect(on["push"]).toEqual({ branches: ["main"] });
    expect(permissions).toEqual({ contents: "read" });
    expect(Object.values(jobs).some((job) => job.permissions !== undefined)).toBe(false);
    const checkout = steps().find((one) => one.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with).toEqual({ "persist-credentials": false, "fetch-depth": 0 });
  });

  test("in every block writes only the upload job's security events, and uses no secret", () => {
    expect(everywhere("permissions")).toEqual([
      { contents: "read" },
      { contents: "read", "security-events": "write", actions: "read" },
    ]);
    const upload = parse(yamlBlocks()[1] ?? "") as Record<string, object>;
    expect(Object.keys(upload)).toEqual(["upload-sarif"]);
    expect(upload["upload-sarif"]).toHaveProperty("permissions.security-events", "write");
    expect(everywhere("secrets")).toEqual([]);
    for (const block of yamlBlocks()) expect(block).not.toMatch(/\bsecrets\b/i);
  });

  test("pins every action, in every block, to a commit id", () => {
    const used = yamlBlocks().flatMap((block) => block.match(/\buses:\s*\S+/g) ?? []);
    expect(used.length).toBeGreaterThan(2);
    for (const one of used) expect(one).toMatch(/@[0-9a-f]{40}$/);
    for (const block of yamlBlocks()) expect(() => parse(block) as unknown).not.toThrow();
  });

  test("installs exact versions, in a directory outside the checkout", () => {
    const installing = steps().filter((one) => /\bnpm (install|i|ci)\b/.test(one.run ?? ""));
    expect(installing).toHaveLength(1);
    expect(installing[0]?.["working-directory"]).toBe("${{ runner.temp }}");
    const installs = installing[0]?.run?.match(/npm (install|i|ci)\b.*/g) ?? [];
    expect(installs).toHaveLength(1);
    const words = installs[0]?.split(/\s+/) ?? [];
    expect(words.slice(0, 4)).toEqual(["npm", "install", "--prefix", "./nightwell-tools"]);
    const packages = words.slice(4);
    expect(packages).toHaveLength(2);
    for (const one of packages) expect(one).toMatch(/^[a-z-]+@\d+\.\d+\.\d+$/);
  });

  test("puts no expression in a script, and writes no database address", () => {
    const scripts = everywhere("run");
    expect(scripts.length).toBeGreaterThan(steps().filter((one) => one.run).length);
    for (const script of scripts) expect(script).not.toContain("${{");
    for (const block of yamlBlocks()) expect(block).not.toMatch(/postgres(ql)?:\/\//);
  });

  test("has nightwell command lines that the argument parser takes", () => {
    const lines = steps().flatMap((one: Step) => commandLines(one.run ?? ""));
    expect(lines.length).toBeGreaterThanOrEqual(6);
    for (const line of lines) {
      expect(() => parseArguments(argvOf(line, ENV)), line).not.toThrow();
    }
    // No nightwell call hides from the lines above.
    const calls = steps().flatMap((one) => one.run?.match(/(?<![\w@/-])nightwell /g) ?? []);
    expect(calls).toHaveLength(lines.length);
  });
});
