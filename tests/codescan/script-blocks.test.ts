import { parse } from "@babel/parser";
import { describe, expect, test } from "vitest";
import {
  MAX_BLOCKS,
  readScriptBlocks,
  type ScriptBlocks,
} from "../../src/codescan/script-blocks.ts";
import { MAX_FILE_BYTES } from "../../src/codescan/walk.ts";
import { fuzzed, timed } from "./fuzzing.ts";

function read(text: string, path = "src/a.vue"): ScriptBlocks {
  const result = timed(() => readScriptBlocks(text, path));
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

const contents = (text: string, path?: string) => read(text, path).blocks.map((b) => b.content);

describe("readScriptBlocks", () => {
  test("Vue: both script blocks, with their language", () => {
    const { blocks } = read(
      `<script lang="ts">export default {}</script>\n<template><a b="</a>"/></template>\n` +
        `<script setup lang='tsx'>\nconst a = 1;\n</script>\n<style>a{}</style>\n`,
    );
    expect(blocks.map((b) => [b.language, b.content])).toEqual([
      ["ts", "export default {}"],
      ["tsx", "\nconst a = 1;\n"],
    ]);
  });

  test("Svelte: module and instance scripts", () => {
    const { blocks } = read(
      `<script context="module">a</script><script module>b</script><script lang=ts>c</script>` +
        `<button on:click={() => d > 1} title={"<script>"}>x</button>`,
      "A.svelte",
    );
    expect(blocks.map((b) => [b.content, b.language])).toEqual([
      ["a", "js"],
      ["b", "js"],
      ["c", "ts"],
    ]);
  });

  test("Astro: the frontmatter and the script tags", () => {
    const { blocks } = read(
      `---\nconst a = "<script>";\n---\n<p/>\n<script>b</script>\n<script is:inline>c</script>\n`,
      "a.astro",
    );
    expect(blocks.map((b) => [b.language, b.content])).toEqual([
      ["ts", 'const a = "<script>";\n'],
      ["ts", "b"],
      ["js", "c"],
    ]);
    expect(contents("\uFEFF\r\n---\r\nx\r\n---\r\n", "a.astro")).toEqual(["x\r\n"]);
    expect(contents("<p>\n---\nx\n---\n", "a.astro")).toEqual([]);
    expect(read("---\nx\n", "a.astro").unterminated).toMatchObject({ line: 1, column: 0 });
  });

  test("gives positions that make a parser report the file's line and column", () => {
    const text = `<template>\r\n</template>\r\n<p/><script setup>const a = 1;\r\n  b();\r\n</script>`;
    const [block] = read(text).blocks;
    expect(block?.start).toEqual({ offset: text.indexOf("const"), line: 3, column: 18 });
    const ast = parse(block?.content ?? "", {
      startIndex: block?.start.offset ?? 0,
      startLine: block?.start.line ?? 1,
      startColumn: block?.start.column ?? 0,
    });
    const [first, second] = ast.program.body;
    expect(first?.loc?.start).toMatchObject({ line: 3, column: 18 });
    expect(second?.loc?.start).toMatchObject({ line: 4, column: 2 });
    expect(second?.start).toBe(text.indexOf("b()"));
  });

  test.each([
    ["<script a=\">\" b='>' c=d>x</script>", ["x"]],
    ['<SCRIPT LANG="TS">x</Script >', ["x"]],
    ["<script\r\n  setup\r\n>x</script\r\n>", ["x"]],
    ["<!-- <script>a</script> --><script>b</script>", ["b"]],
    ['<div title="<script>">a</div><script>b</script>', ["b"]],
    ["<style>.a::after{content:'<script>'}</style><script>b</script>", ["b"]],
    ["{{ a<b }}<p title='x'></p><script>b</script>", ["b"]],
    ['<script>const s = "</scripting>";</script>', ['const s = "</scripting>";']],
    ['<script type="module">x</script>', ["x"]],
    ['<script type="application/x-javascript">x</script>', ["x"]],
    ['<script type="Text/JavaScript; charset=utf-8">x</script>', ["x"]],
    ['<script type="text/babel; x=1">x</script>', []],
    ['<script type="application/ld+json">{}</script>', []],
    ['<script lang="coffee">x</script>', []],
    ["<script />", []],
  ])("cuts %j", (text, expected) => {
    expect(contents(text)).toEqual(expected);
  });

  test("takes no block from a script of another type or one with a source", () => {
    const result = read(
      '<script type="x/y">a</script>\n<script src="./logic.ts"></script>\n' +
        '<script src=../../../up.js /><script src="https://host.invalid/a.js?k=secret"></script>',
    );
    expect(result.blocks).toEqual([]);
    expect(result.otherLanguages).toEqual([]);
    expect(read('<p/>\n<script lang="coffee">x</script>').otherLanguages).toEqual([
      { offset: 5, line: 2, column: 0 },
    ]);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  test.each(["<script>a", '<script a="x>a</script>', "<script", "<!-- ", "<style>a"])(
    "reports what never closes in %j, without guessing",
    (text) => {
      const result = read(`<script>ok</script>\n${text}`);
      expect(result.blocks.map((b) => b.content)).toEqual(["ok"]);
      expect(result.unterminated).toMatchObject({ line: 2, column: 0 });
    },
  );

  test("prototype-named attributes are ordinary data", () => {
    expect(contents("<script __proto__ constructor=1>x</script>")).toEqual(["x"]);
    expect(contents('<script lang="constructor">x</script>')).toEqual([]);
  });

  test("refuses another file, an oversized one and too many blocks", () => {
    expect(readScriptBlocks("", "a.js")).toEqual({
      ok: false,
      reason: "it is not a component file",
    });
    expect(readScriptBlocks("a".repeat(MAX_FILE_BYTES + 1), "a.vue").ok).toBe(false);
    expect(readScriptBlocks("<script></script>".repeat(MAX_BLOCKS + 1), "a.vue")).toEqual({
      ok: false,
      reason: "it has too many script blocks",
    });
  });

  test.each([
    "<".repeat(2_000_000),
    "<a".repeat(1_000_000),
    "<a ".repeat(600_000),
    "<a x={".repeat(300_000),
    '<a x="'.repeat(300_000),
    "<!--".repeat(500_000),
    "</".repeat(1_000_000),
    `<script>${"</".repeat(1_000_000)}`,
    "{".repeat(2_000_000),
    "---\n".repeat(500_000),
    "\n".repeat(2_000_000),
  ])("hostile input ends in time (%#)", (text) => {
    for (const path of ["a.vue", "a.svelte", "a.astro"]) read(text, path);
  });

  test("fuzz", () => {
    const pieces = ["<", ">", "/", "script", "style", "!--", "-->", "=", '"', "'", "{", "}", " "];
    for (const text of fuzzed(6, [...pieces, "\n", "---", "src", "lang", "ts"], 3000)) {
      for (const path of ["a.vue", "a.svelte", "a.astro"]) {
        for (const block of read(text, path).blocks) {
          expect(text.slice(block.start.offset)).toContain(block.content);
        }
      }
    }
  }, 30_000);
});
