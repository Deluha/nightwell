// Matching with the semantics of `.gitignore`. A pattern from a scanned project is hostile, so no
// RegExp is built from it, and matching remembers only the last star it may return to, which keeps the
// work to the pattern's length times the text's length.

import { MAX_IGNORE_PATTERN_LENGTH, MAX_IGNORE_PATTERNS } from "../model/config.ts";

export const MAX_IGNORE_FILE_BYTES = 256 * 1024;
export { MAX_IGNORE_PATTERN_LENGTH, MAX_IGNORE_PATTERNS };

export type IgnoreCap = "file-bytes" | "pattern-count" | "pattern-length";

/** The matching steps still allowed; below zero, matching has stopped and its answers are not valid. */
export interface StepBudget {
  left: number;
}

/** A test that costs more than the step it is called from charges the rest to the budget. */
type CharacterTest = (character: string, budget?: StepBudget) => boolean;
/** One element of a path segment pattern: a star, or a test of exactly one character. */
type Token = "star" | CharacterTest;
type Segment = "globstar" | Token[];

export interface IgnoreRule {
  negated: boolean;
  directoryOnly: boolean;
  segments: Segment[];
}

export interface IgnorePatterns {
  rules: IgnoreRule[];
  /** The caps the text passed; what lies past a cap is not in `rules`. */
  exceeded: IgnoreCap[];
}

export interface IgnoreLayer {
  /** The directory the patterns apply from, project-relative; empty for the root. */
  base: string;
  /** What comes before the project-relative path when the patterns are of a directory above it. */
  prefix?: string;
  patterns: IgnorePatterns;
}

const NAMED_CLASSES: Readonly<Record<string, (code: number) => boolean>> = {
  alnum: (c) => isAlpha(c) || isDigit(c),
  alpha: (c) => isAlpha(c),
  blank: (c) => c === 32 || c === 9,
  cntrl: (c) => c < 32 || c === 127,
  digit: (c) => isDigit(c),
  graph: (c) => c > 32 && c < 127,
  lower: (c) => c >= 97 && c <= 122,
  print: (c) => c >= 32 && c < 127,
  punct: (c) => c > 32 && c < 127 && !isAlpha(c) && !isDigit(c),
  space: (c) => c === 32 || (c >= 9 && c <= 13),
  upper: (c) => c >= 65 && c <= 90,
  xdigit: (c) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102),
};
const isAlpha = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigit = (c: number): boolean => c >= 48 && c <= 57;

const codeOf = (character: string): number => character.codePointAt(0) ?? 0;

/**
 * The class that opens at `characters[start]`, and the index after its `]`; null when it is not
 * closed or names an unknown class, and then the whole pattern matches nothing.
 */
function parseClass(
  characters: readonly string[],
  start: number,
): { test: CharacterTest; end: number } | null {
  let i = start + 1;
  const negated = characters[i] === "!" || characters[i] === "^";
  if (negated) i++;
  const tests: ((code: number) => boolean)[] = [];
  const single = (value: number) => (code: number) => code === value;
  // The character a following `-` starts a range from; a `]` in first place is a plain character.
  let previous: number | null = null;
  do {
    let character = characters[i];
    if (character === undefined) return null;
    if (character === "\\") {
      character = characters[++i];
      if (character === undefined) return null;
      previous = codeOf(character);
      tests.push(single(previous));
    } else if (
      character === "-" &&
      previous !== null &&
      characters[i + 1] !== undefined &&
      characters[i + 1] !== "]"
    ) {
      let high = characters[++i];
      if (high === "\\") high = characters[++i];
      if (high === undefined) return null;
      const low = previous;
      const top = codeOf(high);
      tests.push((code) => code >= low && code <= top);
      previous = null;
    } else if (character === "[" && characters[i + 1] === ":") {
      const close = characters.indexOf("]", i + 2);
      if (close === -1) return null;
      if (close > i + 2 && characters[close - 1] === ":") {
        const name = characters.slice(i + 2, close - 1).join("");
        const named = Object.hasOwn(NAMED_CLASSES, name) ? NAMED_CLASSES[name] : undefined;
        if (named === undefined) return null;
        tests.push(named);
        i = close;
        previous = null;
      } else {
        previous = codeOf(character);
        tests.push(single(previous));
      }
    } else {
      previous = codeOf(character);
      tests.push(single(previous));
    }
    i++;
  } while (characters[i] !== "]");
  return {
    test: (value, budget) => {
      if (budget !== undefined) budget.left -= tests.length;
      const code = codeOf(value);
      return tests.some((test) => test(code)) !== negated;
    },
    end: i + 1,
  };
}

/** The segments of a pattern body; null for a pattern that can match nothing. */
function compile(body: string): Segment[] | null {
  const characters = Array.from(body);
  const segments: Segment[] = [];
  let tokens: Token[] = [];
  let globstar = false;
  const close = (): void => {
    segments.push(globstar ? "globstar" : tokens);
    tokens = [];
    globstar = false;
  };
  const literal = (expected: string): CharacterTest => {
    return (character) => character === expected;
  };
  let i = 0;
  while (i < characters.length) {
    const character = characters[i] ?? "";
    if (character === "/") {
      close();
      i++;
    } else if (character === "\\") {
      const next = characters[i + 1];
      if (next === undefined) return null;
      if (next === "/") close();
      else tokens.push(literal(next));
      i += 2;
    } else if (character === "*") {
      let end = i;
      while (characters[end] === "*") end++;
      const next = characters[end];
      const bounded =
        tokens.length === 0 &&
        (next === undefined || next === "/" || (next === "\\" && characters[end + 1] === "/"));
      if (end - i > 1 && bounded) globstar = true;
      else tokens.push("star");
      i = end;
    } else if (character === "?") {
      tokens.push(() => true);
      i++;
    } else if (character === "[") {
      const parsed = parseClass(characters, i);
      if (parsed === null) return null;
      tokens.push(parsed.test);
      i = parsed.end;
    } else {
      tokens.push(literal(character));
      i++;
    }
  }
  close();
  return segments;
}

/** Removes the trailing spaces that no backslash escapes. */
function trimTrailingSpaces(line: string): string {
  let spaces = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") {
      if (spaces === -1) spaces = i;
      continue;
    }
    spaces = -1;
    if (line[i] === "\\") i++;
  }
  return spaces === -1 ? line : line.slice(0, spaces);
}

function parseRule(line: string): IgnoreRule | null {
  const negated = line.startsWith("!");
  let body = negated ? line.slice(1) : line;
  const directoryOnly = body.endsWith("/");
  if (directoryOnly) body = body.slice(0, -1);
  // A slash at the start or inside ties the pattern to its own directory.
  const anchored = body.includes("/");
  if (body.startsWith("/")) body = body.slice(1);
  if (body === "") return null;
  const segments = compile(body);
  if (segments === null) return null;
  if (!anchored) segments.unshift("globstar");
  // A trailing `**` means everything inside, so it takes at least one more name.
  if (segments.at(-1) === "globstar") segments.push(["star"]);
  return { negated, directoryOnly, segments };
}

/** The first `maxBytes` of a text over that size, without the line the cut falls in. */
function withinBytes(text: string, maxBytes: number): string | null {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return null;
  return bytes.subarray(0, bytes.lastIndexOf("\n", maxBytes - 1) + 1).toString("utf8");
}

export function parseIgnore(text: string): IgnorePatterns {
  const exceeded = new Set<IgnoreCap>();
  const cut = withinBytes(text, MAX_IGNORE_FILE_BYTES);
  if (cut !== null) exceeded.add("file-bytes");
  const rules: IgnoreRule[] = [];
  let count = 0;
  for (const raw of (cut ?? text).replace(/^\uFEFF/, "").split("\n")) {
    if (raw.startsWith("#")) continue;
    const line = trimTrailingSpaces(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
    if (line === "") continue;
    if (line.length > MAX_IGNORE_PATTERN_LENGTH) {
      exceeded.add("pattern-length");
      continue;
    }
    if (count === MAX_IGNORE_PATTERNS) {
      exceeded.add("pattern-count");
      break;
    }
    count++;
    const rule = parseRule(line);
    if (rule !== null) rules.push(rule);
  }
  return { rules, exceeded: [...exceeded] };
}

/**
 * True when the pattern items cover the whole input; `isStar` items take any run of it. Each turn of
 * a loop is a step of the budget, and a spent budget ends the match as a failure.
 */
function wildcard<P, T>(
  pattern: readonly P[],
  input: readonly T[],
  isStar: (item: P) => boolean,
  matches: (item: P, value: T) => boolean,
  budget: StepBudget | undefined,
): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < input.length) {
    if (budget !== undefined && --budget.left < 0) return false;
    const item = pattern[p];
    if (item !== undefined && isStar(item)) {
      star = p++;
      resume = t;
    } else if (item !== undefined && matches(item, input[t] as T)) {
      p++;
      t++;
    } else if (star !== -1) {
      p = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && isStar(pattern[p] as P)) {
    if (budget !== undefined && --budget.left < 0) return false;
    p++;
  }
  return p === pattern.length;
}

const matchesName = (
  segment: Segment,
  name: readonly string[],
  budget: StepBudget | undefined,
): boolean =>
  segment !== "globstar" &&
  wildcard(
    segment,
    name,
    (token) => token === "star",
    (token, character) => token !== "star" && token(character, budget),
    budget,
  );

/** The names of a path as characters, and the offset each name starts at. */
interface Split {
  names: string[][];
  starts: number[];
}

function splitPath(path: string): Split {
  const starts: number[] = [];
  let start = 0;
  const names = path.split("/").map((name) => {
    starts.push(start);
    start += name.length + 1;
    return Array.from(name);
  });
  return { names, starts };
}

/** The names from the one that starts at `offset`, which is the start of a name. */
function namesFrom({ names, starts }: Split, offset: number): string[][] {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((starts[middle] as number) < offset) low = middle + 1;
    else high = middle;
  }
  return names.slice(low);
}

/**
 * Whether the patterns ignore this entry itself, without a look at the directories above it: for a
 * caller that never enters an ignored directory. `layers` go from the lowest precedence to the
 * highest, so the last matching pattern of the last layer that has one decides. With a `budget`, the
 * answer counts only while `budget.left` is not below zero afterwards.
 */
export function matchesIgnore(
  layers: readonly IgnoreLayer[],
  path: string,
  isDirectory: boolean,
  budget?: StepBudget,
): boolean {
  // Split once for all layers of the same prefix: a deep tree has a layer for each directory.
  let split: (Split & { prefix: string }) | undefined;
  for (let l = layers.length - 1; l >= 0; l--) {
    const { base, prefix = "", patterns } = layers[l] as IgnoreLayer;
    const seen = prefix + path;
    if (patterns.rules.length === 0 || (base !== "" && !seen.startsWith(`${base}/`))) continue;
    if (split?.prefix !== prefix) split = { prefix, ...splitPath(seen) };
    const names = namesFrom(split, base === "" ? 0 : base.length + 1);
    for (let r = patterns.rules.length - 1; r >= 0; r--) {
      const rule = patterns.rules[r] as IgnoreRule;
      // Every pattern costs a step, also one that is not tried on this entry.
      if (budget !== undefined && --budget.left < 0) return false;
      if (rule.directoryOnly && !isDirectory) continue;
      const matched = wildcard(
        rule.segments,
        names,
        (segment) => segment === "globstar",
        (segment, name) => matchesName(segment, name, budget),
        budget,
      );
      if (matched) return !rule.negated;
    }
  }
  return false;
}
