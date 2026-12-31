// Reads the workflow and its nightwell commands out of docs/ci-recipe.md, for the recipe's two tests.
import { readFileSync } from "node:fs";
import { parse } from "yaml";

export interface Step {
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  "working-directory"?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

export interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { steps: Step[]; permissions?: Record<string, string> }>;
}

const text = (): string => readFileSync("docs/ci-recipe.md", "utf8");

export const yamlBlocks = (): string[] =>
  [...text().matchAll(/^```yaml\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "");

/** The value of every `key` at any depth of any block. */
export function everywhere(key: string): unknown[] {
  const found: unknown[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    for (const [name, value] of Object.entries(node)) {
      if (name === key) found.push(value);
      visit(value);
    }
  };
  for (const block of yamlBlocks()) visit(parse(block));
  return found;
}

export const workflowText = (): string => yamlBlocks()[0] ?? "";

export const workflow = (): Workflow => parse(workflowText()) as Workflow;

export const steps = (): Step[] => Object.values(workflow().jobs).flatMap((job) => job.steps);

export const step = (name: string): Step => {
  const found = steps().find((one) => one.name === name);
  if (found === undefined) throw new Error(`The recipe has no step "${name}".`);
  return found;
};

export const commandLines = (run: string): string[] =>
  run.split("\n").filter((line) => /^\s*nightwell(\s|$)/.test(line));

/**
 * The arguments of one command line, with its variables filled in. Only plain words and
 * double-quoted words are understood, so anything else in a line fails the test that reads it.
 */
export function argvOf(line: string, env: Record<string, string>): string[] {
  const words = line.trim().match(/"[^"\\`]*"|[^\s"'`\\|&;<>()]+|\S/g) ?? [];
  return words.slice(1).map((word) => {
    if (word.length === 1 && /["'`\\|&;<>()]/.test(word)) {
      throw new Error(`Not a plain command line: ${line}`);
    }
    return word
      .replace(/^"(.*)"$/, "$1")
      .replace(/\$([A-Z_]+)/g, (_, name: string) => env[name] ?? `$${name}`);
  });
}
