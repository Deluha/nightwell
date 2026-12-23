import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, test } from "vitest";
import { createParser, type Parser, type Source } from "../../src/codescan/parse.ts";
import type { ScriptLanguage } from "../../src/codescan/script-blocks.ts";
import { fuzzed } from "./fuzzing.ts";

const parser = createParser();
afterAll(() => parser.close());

const OK = { ok: true, facts: expect.any(Object) as unknown };
const failure = (reason: string) => ({ ok: false, reason, line: null, column: null });
const parse = (text: string, language: ScriptLanguage = "js") => parser.parse({ text, language });

async function using<T>(other: Parser, run: (parser: Parser) => Promise<T>): Promise<T> {
  try {
    return await run(other);
  } finally {
    await other.close();
  }
}

test.each<[ScriptLanguage, string]>([
  ["js", "import a from './a.js'; export default async () => await import(a);"],
  ["js", "const a = require('a'); module.exports = () => <div>{a}</div>;"],
  ["js", "var interface = 010; with (interface) {}"],
  ["js", "await start();"],
  ["js", "\uFEFF#!/usr/bin/env node\nimport data from './a.json' with { type: 'json' };"],
  ["jsx", "export const A = () => <><B c={1} /></>;"],
  ["ts", "const a = <string>b; const f = <T>(x: T): T => x; export = f;"],
  ["ts", "class A { constructor(@Inject() private b: B) {} @Get() c(@Body() d: D) {} }"],
  ["ts", "@sealed export class A { accessor b = 1 } const c = d satisfies E; enum F { G }"],
  ["ts", "import type { A } from 'a'; import fs = require('fs'); declare module 'x' {}"],
  ["tsx", "export const A = <T,>({ b }: { b: T }) => <p>{String(b)}</p>;"],
])("parses %s: %s", async (language, text) => {
  expect(await parse(text, language)).toEqual(OK);
});

test.each<[ScriptLanguage, string]>([
  ["ts", "const a = <b>c</b>;"],
  ["js", "const a: string = 1;"],
  ["tsx", "const a = <string>b;"],
])("leaves out of %s what belongs elsewhere: %s", async (language, text) => {
  expect(await parse(text, language)).toMatchObject({ ok: false, reason: "syntax" });
});

test.each<[ScriptLanguage, string]>([
  ["ts", "export const a: number;"],
  ["js", "if (!a) return;\nreturn 1;"],
  ["ts", "const a = await b(); if (!a) return redirect('/');"],
])("takes %s that some tool accepts: %s", async (language, text) => {
  expect(await parse(text, language)).toEqual(OK);
});

// Stated limits: the parser cannot recover from these.
test.each<[ScriptLanguage, string]>([
  ["ts", "export @dec class A {}"],
  ["js", "// @flow\nfunction f(a: string) {}"],
])("does not take %s: %s", async (language, text) => {
  expect(await parse(text, language)).toMatchObject({ ok: false, reason: "syntax" });
});

describe("positions", () => {
  const text = "const ok = 1;\nconst secretValue = ;";

  test("are those of the file, and no source text comes with them", async () => {
    expect(await parse(text)).toEqual({ ok: false, reason: "syntax", line: 2, column: 20 });
  });

  test("count from where a block starts", async () => {
    const start = { offset: 100, line: 7, column: 8 };
    const block = (content: string): Source => ({ text: content, language: "ts", start });
    expect(await parser.parse(block(text))).toMatchObject({ line: 8, column: 20 });
    expect(await parser.parse(block("const = 1;"))).toMatchObject({ line: 7, column: 14 });
  });
});

test.each(["(", "[", "{"])("nesting %s very deeply is a resource limit", async (open) => {
  const close = { "(": ")", "[": "]", "{": "}" }[open] ?? "";
  const deep = open.repeat(50_000) + close.repeat(50_000);
  expect(await parse(deep)).toEqual(failure("resource-limit"));
  expect(await parse("a();")).toEqual(OK);
});

const LARGE = "a = [1, 2, 3];\n".repeat(600_000);

test("a file over the time limit fails and the next one is parsed", async () => {
  await using(createParser({ timeMs: 300 }), async (limited) => {
    const results = [LARGE, "a();"].map((text) => limited.parse({ text, language: "js" }));
    expect(await Promise.all(results)).toEqual([failure("time-limit"), OK]);
  });
}, 30_000);

test("random text gives a result and never ends the parser", async () => {
  const pieces = ["const ", "a", "=", "<", ">", "(", ")", "{", "}", "`", "${", "/", "*", "'", "\n"];
  for (const [i, text] of fuzzed(7, pieces, 600).entries()) {
    const result = await parse(text, (["js", "jsx", "ts", "tsx"] as const)[i % 4]);
    if (!result.ok) expect(result.reason).toBe("syntax");
  }
});

// A child process without NODE_OPTIONS: a heap size given there replaces the worker's memory limit.
function child(body: string): unknown {
  const module = new URL("../../src/codescan/parse.ts", import.meta.url).href;
  const script = `const { createParser } = await import(${JSON.stringify(module)});\n${body}`;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 25_000,
  });
  return JSON.parse(output);
}

test("a file over the memory limit fails and the next one is parsed", () => {
  const body = `
    const parser = createParser({ memory: { maxOldGenerationSizeMb: 32 } });
    const parse = (text) => parser.parse({ text, language: "js" });
    const large = "a = [1, 2, 3];\\n".repeat(600_000);
    console.log(JSON.stringify([await parse(large), await parse("a();")]));`;
  expect(child(body)).toEqual([failure("resource-limit"), OK]);
}, 30_000);

test.each(["await parser.close();", ""])(
  "a process with an idle or closed parser ends (%j)",
  (end) => {
    const body = `
      const parser = createParser();
      const source = { text: "a();", language: "js" };
      console.log(JSON.stringify([await parser.parse(source), await parser.parse(source)]));
      ${end}`;
    expect(child(body)).toEqual([OK, OK]);
  },
  30_000,
);
