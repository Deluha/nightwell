import { describe, expect, test } from "vitest";
import { readConfigText } from "../../src/codescan/config-text.ts";
import { MAX_ENTRIES } from "../../src/codescan/input.ts";
import { MAX_FILE_BYTES } from "../../src/codescan/walk.ts";
import { fuzzed, timed } from "./fuzzing.ts";

const PIECES = [
  "[",
  "]",
  "{",
  "}",
  ".",
  "=",
  '"',
  "'",
  "\n",
  ",",
  ":",
  "a",
  "__proto__",
  "//",
  "#",
];

const fill = (unit: string, size = 2 * 1024 * 1024): string =>
  unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

describe.each(["json", "jsonc", "toml"] as const)("the %s reader", (format) => {
  test("survives random text", () => {
    for (const text of fuzzed(11, PIECES, 1500)) timed(() => readConfigText(text, format));
  });

  test.each([
    ["deep nesting", "["],
    ["deep tables", "{a="],
    ["dotted keys", "a."],
    ["many lines", "a=1\n"],
    ["many headers", "[a]\n"],
    ["quotes", '"""'],
  ])("is bounded on 2 MiB of %s", (_label, unit) => {
    expect(MAX_FILE_BYTES).toBeGreaterThan(0);
    timed(() => readConfigText(fill(unit), format));
  });
});

test.each([
  ["toml", "[__proto__]\nx = 1\n[constructor]\ny = 2\n"],
  ["json", '{"__proto__": {"x": 1}, "constructor": {"y": 2}}'],
] as const)("keeps __proto__ and constructor as plain keys (%s)", (format, text) => {
  const parsed = readConfigText(text, format);
  expect(parsed.ok && [...parsed.value.keys()]).toEqual(["__proto__", "constructor"]);
  expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
});

test("a key given twice is a gap in TOML and the last value in JSON", () => {
  expect(readConfigText("a = 1\na = 2\n", "toml").ok).toBe(false);
  const json = readConfigText('{"a": 1, "a": "b"}', "json");
  expect(json.ok && json.value.get("a")).toBe("b");
});

test("an integer over 2^53 is read, and is null like any number", () => {
  const read = readConfigText("a = 9007199254740993\nb = 'x'\n", "toml");
  expect(read.ok && [...read.value]).toEqual([
    ["a", null],
    ["b", "x"],
  ]);
});

test("a file with more entries than the cap is refused", () => {
  const listed = (count: number): string => `a = [${"1,".repeat(count)}]\n`;
  // The table and the list are two entries of their own.
  expect(readConfigText(listed(MAX_ENTRIES - 2), "toml").ok).toBe(true);
  expect(readConfigText(listed(MAX_ENTRIES - 1), "toml")).toEqual({
    ok: false,
    reason: "it has too many entries",
  });
});

test("comments are refused in json and accepted in jsonc", () => {
  const text = '// note\n{"a": "b" /* note */}';
  expect(readConfigText(text, "json").ok).toBe(false);
  expect(readConfigText(text, "jsonc").ok).toBe(true);
});
