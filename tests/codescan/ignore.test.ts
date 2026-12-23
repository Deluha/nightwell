import { describe, expect, it, vi } from "vitest";
import {
  matchesIgnore,
  MAX_IGNORE_FILE_BYTES,
  MAX_IGNORE_PATTERN_LENGTH,
  MAX_IGNORE_PATTERNS,
  parseIgnore,
  type IgnoreLayer,
} from "../../src/codescan/ignore.ts";
import { loadCodePack } from "../../src/engine/pack.ts";

const layer = (text: string, base = ""): IgnoreLayer => ({ base, patterns: parseIgnore(text) });
/** Whether the path is ignored; nothing below an ignored directory can be included again. */
function isIgnored(layers: readonly IgnoreLayer[], path: string, isDirectory: boolean): boolean {
  const parts = path.split("/");
  return parts.some((_, index) =>
    matchesIgnore(
      layers,
      parts.slice(0, index + 1).join("/"),
      index < parts.length - 1 || isDirectory,
    ),
  );
}
const ignored = (text: string, path: string, isDirectory = false): boolean =>
  isIgnored([layer(text)], path, isDirectory);

// Pattern text, paths it ignores, paths it does not.
const CASES: [string, string, string[], string[]][] = [
  ["a name at any depth", "a.log", ["a.log", "x/y/a.log"], ["a.logs", "x/ba.log"]],
  ["a comment and blank lines", "# a\n\n   \n", [], ["# a", "a"]],
  ["an escaped hash and bang", "\\#a\n\\!b", ["#a", "!b"], ["a", "b"]],
  ["trailing spaces", "a   ", ["a"], ["a "]],
  ["an escaped trailing space", "a\\ ", ["a "], ["a"]],
  ["leading spaces", "  a", ["  a"], ["a"]],
  ["CRLF and a byte order mark", "\uFEFFa\r\nb\r\n", ["a", "b"], ["c"]],
  ["a leading slash", "/a", ["a"], ["x/a"]],
  ["an inner slash", "x/a", ["x/a"], ["a", "y/x/a"]],
  ["a star", "a*.js", ["a.js", "abc.js", "x/ab.js"], ["b.js", "a/b.js"]],
  ["a star in a path", "x/*", ["x/a"], ["x", "y/x/a"]],
  ["a question mark", "a?c", ["abc"], ["ac", "abbc", "a/c"]],
  ["a class", "[ab]1", ["a1", "b1"], ["c1"]],
  ["a range", "f[0-9]", ["f5"], ["fa"]],
  ["a class negated with !", "f[!0-9]", ["fa"], ["f1"]],
  ["a class negated with ^", "f[^0-9]", ["fa"], ["f1"]],
  ["a closing bracket first", "[]a]", ["]", "a"], ["b"]],
  ["a named class", "f[[:digit:]]", ["f1"], ["fa"]],
  ["an unclosed class", "f[a", [], ["f[a", "fa"]],
  ["a trailing backslash", "a\\", [], ["a", "a\\"]],
  ["an escaped star", "a\\*", ["a*"], ["ab"]],
  ["a leading **", "**/a/b", ["a/b", "x/y/a/b"], ["b", "a/c/b"]],
  ["a middle **", "a/**/b", ["a/b", "a/x/y/b"], ["x/a/b", "ab"]],
  ["a trailing **", "a/**", ["a/x", "a/x/y"], ["a", "b/a/x"]],
  ["** that is not a whole segment", "a**b", ["ab", "axxb"], ["a/b"]],
  ["a bare slash and bang", "/\n!", [], ["a"]],
];

describe("the ignore matcher", () => {
  it.each(CASES)("reads %s", (_, text, yes, no) => {
    for (const path of yes) expect(ignored(text, path), path).toBe(true);
    for (const path of no) expect(ignored(text, path), path).toBe(false);
  });

  it("applies a trailing slash to directories only", () => {
    expect(ignored("a/", "a", true)).toBe(true);
    expect(ignored("a/", "x/a", true)).toBe(true);
    expect(ignored("a/", "a")).toBe(false);
    expect(ignored("a/", "a/file")).toBe(true);
  });

  it("lets the last match win and cannot include below an ignored directory", () => {
    expect(ignored("*.log\n!keep.log", "keep.log")).toBe(false);
    expect(ignored("!keep.log\n*.log", "keep.log")).toBe(true);
    expect(ignored("d/\n!d/keep", "d/keep")).toBe(true);
    expect(ignored("d/*\n!d/keep", "d/keep")).toBe(false);
  });

  it("lets a deeper file beat a shallower one, within its own directory", () => {
    const layers = [layer("*.log\n!b.txt"), layer("!a.log\n/b.txt", "sub")];
    expect(isIgnored(layers, "sub/a.log", false)).toBe(false);
    expect(isIgnored(layers, "a.log", false)).toBe(true);
    expect(isIgnored(layers, "sub/b.txt", false)).toBe(true);
    expect(isIgnored(layers, "sub/x/b.txt", false)).toBe(false);
    expect(isIgnored(layers, "subway/b.txt", false)).toBe(false);
  });

  it("looks at the entry alone when asked to", () => {
    expect(matchesIgnore([layer("d/")], "d/file", false)).toBe(false);
  });

  it("does not backtrack exponentially", () => {
    const stars = `${"*a".repeat(400)}b`;
    const globstars = `${"**/a/".repeat(150)}b`;
    const started = Date.now();
    for (let i = 0; i < 20; i++) {
      expect(ignored(stars, "a".repeat(250))).toBe(false);
      expect(ignored(globstars, "a/".repeat(200) + "a")).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });

  const spent = (text: string, path: string): number => {
    const budget = { left: 1_000_000 };
    matchesIgnore([layer(text)], path, false, budget);
    return 1_000_000 - budget.left;
  };

  it("counts pattern count, name length and pattern length against a budget", () => {
    expect(spent("x\ny\nz", "a")).toBeGreaterThan(spent("x", "a"));
    expect(spent("*b", "a".repeat(100))).toBeGreaterThan(spent("*b", "a"));
    expect(spent("*abcdefghx", "abcdefgh".repeat(9))).toBeGreaterThan(
      spent("*ax", "abcdefgh".repeat(9)),
    );
    expect(spent(`[${"b".repeat(500)}]`, "a")).toBeGreaterThan(500);
    expect(spent("a/b/c/d", "a/b/c/d")).toBeGreaterThan(spent("a", "a"));
  });

  it("stops matching when the budget is spent", () => {
    const budget = { left: 2 };
    expect(matchesIgnore([layer("abcdef")], "abcdef", false, budget)).toBe(false);
    expect(budget.left).toBeLessThan(0);
    expect(matchesIgnore([layer("abcdef")], "abcdef", false)).toBe(true);
  });

  it("reports each cap it passes", () => {
    const long = parseIgnore(`${"a".repeat(MAX_IGNORE_PATTERN_LENGTH + 1)}\nb`);
    expect(long.exceeded).toEqual(["pattern-length"]);
    expect(long.rules).toHaveLength(1);
    const many = parseIgnore("a\n".repeat(MAX_IGNORE_PATTERNS + 1));
    expect(many.exceeded).toEqual(["pattern-count"]);
    expect(many.rules).toHaveLength(MAX_IGNORE_PATTERNS);
    const comments = `#${"x".repeat(MAX_IGNORE_FILE_BYTES - 6)}\n`;
    const big = parseIgnore(`first\n${comments}last\n`);
    expect(big.exceeded).toEqual(["file-bytes"]);
    expect(big.rules).toHaveLength(1);
    expect(parseIgnore("a").exceeded).toEqual([]);
  });

  it("ignores what the pack's defaults name, at any depth", () => {
    const layers = [layer(loadCodePack().code.ignore.join("\n"))];
    for (const path of [
      "node_modules/x",
      "a/dist/x",
      "supabase/.temp/x",
      "a/supabase/.branches/x",
    ]) {
      expect(isIgnored(layers, path, false), path).toBe(true);
    }
    expect(isIgnored(layers, "lib/app.min.js", false)).toBe(true);
    expect(isIgnored(layers, "tests/app.test.js", false)).toBe(false);
    expect(isIgnored(layers, "supabase/functions/a.ts", false)).toBe(false);
  });
});

describe("layers of a deep tree", () => {
  it("splits the path into characters once, not once for each layer", () => {
    const patterns = parseIgnore("zz");
    const names = Array.from({ length: 30 }, (_, i) => `d${i}`);
    const layers = names.map((_, i) => ({ base: names.slice(0, i).join("/"), patterns }));
    const split = vi.spyOn(Array, "from");
    expect(matchesIgnore(layers, names.join("/"), false)).toBe(false);
    const calls = split.mock.calls.length;
    split.mockRestore();
    expect(calls).toBe(names.length);
  });

  it("applies each layer from its own directory", () => {
    const layers = [{ base: "a/b", patterns: parseIgnore("/c") }];
    expect(matchesIgnore(layers, "a/b/c", false)).toBe(true);
    expect(matchesIgnore(layers, "a/b/d/c", false)).toBe(false);
  });
});
