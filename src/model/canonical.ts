// The one deterministic form of every document Nightwell writes, and the one encoding of text for a
// terminal (R10).

/** What JSON leaves raw but a terminal acts on: DEL, C1 controls, bidirectional and line controls. */
const BEYOND_JSON =
  "\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff";
const IN_JSON = new RegExp(`[${BEYOND_JSON}]`, "g");
const IN_TEXT = new RegExp(`[\\u0000-\\u001f${BEYOND_JSON}]`, "g");

const escape = (character: string): string =>
  `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** Text read from outside the process, with every character a terminal acts on written as `\uXXXX`. */
export function escapeForTerminal(text: string): string {
  return text.replace(IN_TEXT, escape);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => compareStrings(a, b))
        .map(([key, v]) => [key, sortKeys(v)]),
    );
  }
  return value;
}

/**
 * Deterministic JSON: sorted keys, two-space indent, a trailing newline. Characters a terminal acts
 * on are escaped, so the text is safe to print.
 */
export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(sortKeys(value), null, 2).replace(IN_JSON, escape)}\n`;
}
