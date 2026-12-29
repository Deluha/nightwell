import { TERMINAL_ACTIVE } from "../model/canonical.ts";

// A backslash is encoded too, so an encoded text cannot be forged by writing an escape by hand.
const ENCODED = new RegExp(`[\\\\${TERMINAL_ACTIVE}]`, "gu");

function escape(character: string): string {
  if (character === "\\") return "\\\\";
  const code = character.codePointAt(0) ?? 0;
  const hex = code.toString(16);
  if (code < 0x100) return `\\x${hex.padStart(2, "0")}`;
  return code <= 0xffff ? `\\u${hex.padStart(4, "0")}` : `\\u{${hex}}`;
}

/**
 * The one encoding of text read from outside the process for a terminal (R10): every character a
 * terminal acts on, and the backslash, becomes a visible escape such as `\x1b` or `\u202e`.
 */
export function encodeForTerminal(text: string): string {
  return text.replace(ENCODED, escape);
}

/** The text encoded, cut to at most `max` characters of output with a closing `…` when it is cut. */
export function encodeWithin(text: string, max: number): string {
  const encoded = encodeForTerminal(text);
  if (encoded.length <= max) return encoded;
  let kept = "";
  for (const character of text) {
    const piece = encodeForTerminal(character);
    if (kept.length + piece.length > Math.max(0, max - 1)) break;
    kept += piece;
  }
  return `${kept}…`;
}

/** The leading characters whose encodings together fit in `max`. */
function fitting(characters: readonly string[], max: number): string[] {
  const kept: string[] = [];
  let length = 0;
  for (const character of characters) {
    const piece = encodeForTerminal(character);
    if (length + piece.length > max) break;
    length += piece.length;
    kept.push(piece);
  }
  return kept;
}

/** The start a cut middle leaves in front of a long tail. */
const LEAST_START = 8;

/**
 * Like `encodeWithin`, but the middle is cut: the start and the end stay, with `…` between. `tail` is
 * the end of `text` that is kept whole wherever it fits.
 */
export function encodeWithinMiddle(text: string, max: number, tail = ""): string {
  const encoded = encodeForTerminal(text);
  if (encoded.length <= max) return encoded;
  const room = Math.max(0, max - 1);
  const half = Math.floor(room / 2);
  const wanted = Math.min(encodeForTerminal(tail).length, room - LEAST_START);
  const characters = Array.from(text);
  const end = fitting([...characters].reverse(), Math.max(half, wanted))
    .reverse()
    .join("");
  return `${fitting(characters, room - end.length).join("")}…${end}`;
}

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Text for HTML, in an element or in a double-quoted attribute (R10): the characters the terminal
 * escapes show as the same escapes, then markup characters become entities.
 */
export function encodeForHtml(text: string): string {
  return encodeForTerminal(text).replace(/[&<>"']/g, (character) => HTML_ENTITIES[character] ?? "");
}

/**
 * A link is made only to an https address that holds nothing a destination could be ended with, and
 * no user information, which would make another host read as the address.
 */
export function linkable(url: string): boolean {
  return (
    encodeForTerminal(url) === url &&
    /^https:\/\/[^\s<>"'`]+$/.test(url) &&
    // An `@` before the path, even with nothing before it, which parsing would drop unseen.
    !/^https:\/+[^/?#]*@/.test(url) &&
    URL.canParse(url)
  );
}
