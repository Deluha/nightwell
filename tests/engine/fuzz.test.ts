import { describe, expect, test, vi } from "vitest";
import { MAX_YAML_BYTES, MAX_YAML_SIZE_TEXT, parseYaml } from "../../src/engine/yaml.ts";
import { InputFormatError } from "../../src/model/errors.ts";
import { buildSchemas, SCHEMA_NAMES, validate } from "../../src/model/index.ts";
import { seededRandom } from "../collect/random.ts";

// Catches a hang only, never a slow parse: a slow runner needs over 2 s for what takes 0.5 s elsewhere.
// The growth test below catches time quadratic in the input, and only in the shapes it lists.
const LIMIT_MS = 10_000;
// Raised from the default so that one slow parse fails on LIMIT_MS, with its assertion, before the
// runner's timeout. A test of many parses is bounded by this timeout as a whole.
vi.setConfig({ testTimeout: 90_000 });

/** Parses, and returns the outcome; anything but a value or an InputFormatError fails the test. */
function attempt(text: string): { value: unknown; error: InputFormatError | null } {
  const started = performance.now();
  let outcome: { value: unknown; error: InputFormatError | null };
  try {
    outcome = { value: parseYaml(text, "fuzz.yaml"), error: null };
  } catch (error) {
    expect(error).toBeInstanceOf(InputFormatError);
    outcome = { value: undefined, error: error as InputFormatError };
  }
  expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  return outcome;
}

const YAML_PIECES = [
  "a",
  "b: ",
  "- ",
  ": ",
  "[",
  "]",
  "{",
  "}",
  ",",
  "&x ",
  "*x",
  "!!str ",
  "!foo ",
  "? ",
  "|\n  ",
  ">\n ",
  "'",
  '"',
  "#",
  "\n",
  "\n  ",
  "---\n",
  "...\n",
  "<<: ",
  "%YAML 1.2\n",
  "\t",
  "\u0000",
  "﻿",
  "1e3",
  ".inf",
  "null",
  "~",
];

describe("parseYaml fuzz", () => {
  test("random bytes never throw anything but InputFormatError, and finish quickly", () => {
    const random = seededRandom(21);
    for (let i = 0; i < 1500; i++) {
      const bytes = Uint8Array.from({ length: Math.floor(random() * 600) }, () =>
        Math.floor(random() * 256),
      );
      attempt(new TextDecoder().decode(bytes));
    }
  });

  test("random YAML-like text never throws anything but InputFormatError", () => {
    const random = seededRandom(22);
    let parsed = 0;
    for (let i = 0; i < 3000; i++) {
      const text = Array.from(
        { length: Math.floor(random() * 40) },
        () => YAML_PIECES[Math.floor(random() * YAML_PIECES.length)],
      ).join("");
      if (attempt(text).error === null) parsed++;
    }
    expect(parsed).toBeGreaterThan(0);
  });

  test("a valid document parses to plain data", () => {
    expect(attempt("a: [1, 'x', {b: true}]\nc: ~\nd: 1.5\ne: text\n").value).toEqual({
      a: [1, "x", { b: true }],
      c: null,
      d: 1.5,
      e: "text",
    });
    expect(attempt("").value).toBeNull();
    expect(attempt("- 1\n- 2\n").value).toEqual([1, 2]);
  });

  test("an error names the file and the position, never the text", () => {
    const secret = "secret-value";
    const { error } = attempt(`a: 1\na: ${secret}\n`);
    expect(error?.file).toBe("fuzz.yaml");
    expect(error?.message).toContain('"fuzz.yaml"');
    expect(error?.message).toContain("line 2, column 1");
    expect(`${error?.message}${error?.problems.join()}`).not.toContain(secret);
  });

  describe.each([
    ["deep flow nesting", "[".repeat(500_000)],
    ["deep flow nesting over lines", "[\n".repeat(500_000)],
    ["deep flow mappings", "{a: ".repeat(200_000)],
    ["deep flow nesting that closes", "[".repeat(30) + "1" + "]".repeat(30) + "\n"],
    [
      "deep block sequences",
      Array.from({ length: 3000 }, (_, i) => `${" ".repeat(i)}- `).join("\n"),
    ],
    [
      "deep block mappings",
      Array.from({ length: 3000 }, (_, i) => `${" ".repeat(i)}a:`).join("\n"),
    ],
    ["a long flat sequence", "- 1\n".repeat(60_000)],
    ["an alias bomb", "a: &a [x, x, x]\nb: &b [*a, *a, *a]\nc: &c [*b, *b, *b]\nd: [*c, *c, *c]\n"],
    ["an alias to nothing", "a: *missing\n"],
    ["a merge key alias", "a: &x {b: 1}\nc:\n  <<: *x\n"],
    ["duplicate keys", "a: 1\na: 2\n"],
    ["duplicate keys in flow", "{a: 1, a: 2}"],
    ["a custom tag", "a: !custom 1\n"],
    ["a tag handle", "%TAG !e! tag:example.com,2000:\n---\na: !e!x 1\n"],
    ["a set tag", "a: !!set {x}\n"],
    ["two documents", "a: 1\n---\nb: 2\n"],
    ["a binary tag", "a: !!binary aGVsbG8=\n"],
    ["many distinct keys", Array.from({ length: 30_000 }, (_, i) => `${i}: 1`).join("\n")],
    [
      "many distinct flow keys",
      `{${Array.from({ length: 30_000 }, (_, i) => `${i}:1`).join(",")}}`,
    ],
    ["a collection as a key", "? [a, b]\n: 1\n"],
    ["a null byte", "a: \u0000\n"],
    ["a long scalar", `a: ${"x".repeat(250_000)}\n`],
  ])("hostile: %s", (_, text) => {
    test("ends with a value or an InputFormatError within the limit", () => {
      attempt(text);
    });
  });

  // The large sizes. A scalar parses so fast that even near the size cap it takes only tens of ms.
  test.each([
    ["sequence items", 30_000, (n: number) => "- 1\n".repeat(n)],
    [
      "distinct keys",
      30_000,
      (n: number) => Array.from({ length: n }, (_, i) => `${i}: 1`).join("\n"),
    ],
    [
      "distinct flow keys",
      30_000,
      (n: number) => `{${Array.from({ length: n }, (_, i) => `${i}:1`).join(",")}}`,
    ],
    ["characters of a quoted scalar", 128_000, (n: number) => `a: '${"''".repeat(n)}'\n`],
    ["lines of a block scalar", 250_000, (n: number) => `a: |\n${"\n".repeat(n)}  x\n`],
  ])("four times the %s takes about four times as long, not sixteen", (_, size, build) => {
    const best = (text: string): number =>
      Math.min(
        ...[1, 2, 3, 4, 5].map(() => {
          const started = performance.now();
          expect(attempt(text).error).toBeNull();
          return performance.now() - started;
        }),
      );
    expect(best(build(size)) / best(build(size / 4))).toBeLessThan(10);
  });

  test("a file of the cap plus one byte is refused before parsing", () => {
    const over = `${"a".repeat(MAX_YAML_BYTES)}b`;
    expect(attempt(over).error?.message).toContain(MAX_YAML_SIZE_TEXT);
    expect(attempt("a".repeat(MAX_YAML_BYTES)).error).toBeNull();
    // Counted in bytes, not characters.
    expect(attempt("é".repeat(MAX_YAML_BYTES / 2 + 1)).error?.message).toContain(
      MAX_YAML_SIZE_TEXT,
    );
  });

  test.each([
    ["an alias", "a: &x 1\nb: *x\n", "alias"],
    ["a custom tag", "a: !custom 1\n", "TAG_RESOLVE_FAILED"],
    ["a duplicate key", "a: 1\na: 2\n", "DUPLICATE_KEY at line 2, column 1"],
    ["a duplicate key in flow", "{a: 1, b: 2, a: 3}", "DUPLICATE_KEY at line 1, column 14"],
    ["a duplicate key written two ways", "1: a\n'1': b\n", "DUPLICATE_KEY"],
    ["nesting of 33 levels", `${"[".repeat(33)}${"]".repeat(33)}`, "32 levels"],
    [
      "block nesting of 33 levels",
      Array.from({ length: 33 }, (_, i) => `${" ".repeat(i * 2)}a:`).join("\n") + " 1\n",
      "32 levels",
    ],
  ])("%s is refused", (_, text, reason) => {
    expect(attempt(text).error?.message).toContain(reason);
  });

  test("a collection used as a key is refused", () => {
    expect(attempt("? [a]\n: 1\n").error?.message).toContain("key");
  });

  test("nesting of 32 levels is allowed, and brackets in quotes and comments do not count", () => {
    expect(attempt(`${"[".repeat(32)}${"]".repeat(32)}`).error).toBeNull();
    expect(
      attempt(`a: "${"[".repeat(100)}"\nb: '${"{".repeat(100)}'\n# ${"[".repeat(100)}\n`).error,
    ).toBeNull();
    expect(attempt(`a: "x\\"${"[".repeat(100)}"\n`).error).toBeNull();
    expect(attempt(`a: it's ${"[".repeat(40)}\n`).error).not.toBeNull();
    expect(attempt(`${"]".repeat(50)}\n`).error).not.toBeNull();
  });
});

describe("validate fuzz", () => {
  function randomJson(random: () => number, depth: number): unknown {
    const pick = Math.floor(random() * (depth > 4 ? 6 : 8));
    switch (pick) {
      case 0:
        return null;
      case 1:
        return random() < 0.5;
      case 2:
        return Math.floor(random() * 100) - 50;
      case 3:
        return random() * 10;
      case 4:
        return ["", "a", "db.auth.x", "auth", "__proto__", "0.1.0"][Math.floor(random() * 6)];
      case 5:
        return undefined;
      case 6:
        return Array.from({ length: Math.floor(random() * 4) }, () =>
          randomJson(random, depth + 1),
        );
      default: {
        const keys = ["schema_version", "rules", "match", "all", "any", "not", "family", "id", "x"];
        return Object.fromEntries(
          Array.from({ length: Math.floor(random() * 5) }, () => [
            keys[Math.floor(random() * keys.length)],
            randomJson(random, depth + 1),
          ]),
        );
      }
    }
  }

  test("random JSON values never throw and always give strings", () => {
    const random = seededRandom(31);
    const schemas = buildSchemas("v0.0.0");
    for (let i = 0; i < 4000; i++) {
      const value = randomJson(random, 0);
      for (const name of SCHEMA_NAMES) {
        const problems = validate(schemas[name], value);
        expect(problems.every((problem) => typeof problem === "string")).toBe(true);
        expect(problems.length).toBeLessThanOrEqual(100);
      }
    }
  });

  test("values that are not JSON never throw", () => {
    const schema = buildSchemas("v0.0.0")["rule-file"];
    const cycle: Record<string, unknown> = {};
    cycle["rules"] = [cycle];
    for (const value of [cycle, () => 1, Symbol("s"), 10n, new Date(0), new Map(), NaN, Infinity]) {
      expect(() => validate(schema, value)).not.toThrow();
    }
  });
});
