// The one deterministic form of every document Nightwell writes. The characters a terminal acts on are
// defined here once; the terminal encoder in src/report/ uses the same set (R10).

/**
 * The body of a character class (flag `u`): every character a terminal acts on. Controls, format
 * characters (bidirectional, zero-width, tags), line and paragraph separators and lone surrogates.
 */
export const TERMINAL_ACTIVE = "\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}";
/** The layout's own line feed is left out of the match, so the replace sees only the characters it changes. */
// `##[` in a string is a legacy CI command anywhere in a log line (actions/runner,
// ActionCommand.cs, read 2026-12-29); only a string holds `#`, so the escape parses back equal.
const ACTIVE = new RegExp(`(?!\\n)[${TERMINAL_ACTIVE}]|(?<=##)\\[`, "gu");

/** Code-unit order, so a result never depends on the locale. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// JSON has no code point escape: a code point beyond the BMP is written as its surrogate pair.
const escapeUnits = (character: string): string =>
  Array.from(
    { length: character.length },
    (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
  ).join("");

/**
 * The replacer that sorts the keys of each object as `JSON.stringify` reaches it, so no copy of the
 * whole document is held: only the sorted twins of the objects along the current path exist, each
 * released once it is written. The input is plain JSON data (`toJSON` and `Date` are not the model's).
 * `Object.fromEntries` defines each key, so an own `__proto__` key survives as data.
 */
function sortedKeys(_key: string, value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort(compareText)
      .map((key) => [key, (value as Record<string, unknown>)[key]]),
  );
}

/**
 * Deterministic JSON: sorted keys, two-space indent, a trailing newline. Characters a terminal acts
 * on are escaped, so the text is safe to print. JSON itself has escaped the C0 controls, so the only
 * raw control left is the layout's own line feed.
 */
export function canonicalJson(value: unknown): string {
  return `${canonicalBody(value)}\n`;
}

/**
 * The size in bytes of `canonicalJson(value)` as UTF-8, measured without building the text with its
 * line feed appended, which would copy a large document once more.
 */
export function canonicalBytes(value: unknown): number {
  return Buffer.byteLength(canonicalBody(value), "utf8") + 1;
}

function canonicalBody(value: unknown): string {
  return JSON.stringify(value, sortedKeys, 2).replace(ACTIVE, escapeUnits);
}
