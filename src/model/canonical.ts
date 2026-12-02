// The one deterministic form of every document Nightwell writes. The characters a terminal acts on are
// defined here once; the terminal encoder in src/report/ uses the same set (R10).

/**
 * The body of a character class (flag `u`): every character a terminal acts on. Controls, format
 * characters (bidirectional, zero-width, tags), line and paragraph separators and lone surrogates.
 */
export const TERMINAL_ACTIVE = "\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}";
const ACTIVE = new RegExp(`[${TERMINAL_ACTIVE}]`, "gu");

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

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => compareText(a, b))
        .map(([key, v]) => [key, sortKeys(v)]),
    );
  }
  return value;
}

/**
 * Deterministic JSON: sorted keys, two-space indent, a trailing newline. Characters a terminal acts
 * on are escaped, so the text is safe to print. JSON itself has escaped the C0 controls, so the only
 * raw control left is the layout's own line feed.
 */
export function canonicalJson(value: unknown): string {
  const text = JSON.stringify(sortKeys(value), null, 2);
  return `${text.replace(ACTIVE, (character) => (character === "\n" ? character : escapeUnits(character)))}\n`;
}
