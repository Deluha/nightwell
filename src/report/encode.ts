import { TERMINAL_ACTIVE } from "../model/canonical.ts";

// A CI runner takes `##[name]` anywhere in a line of a log, and `::name::` at the start of one after
// white space (actions/runner, src/Runner.Common/ActionCommand.cs, read 2026-12-29).
const COMMAND_FORMS = String.raw`(?<=##)\[|(?<=(?:^|\s)):(?=:)`;

// A backslash is encoded too, so an encoded text cannot be forged by writing an escape by hand.
const ENCODED = new RegExp(`[\\\\${TERMINAL_ACTIVE}]|${COMMAND_FORMS}`, "gu");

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

/** The output piece of each character as the whole text encodes it, so a cut loses no context. */
function pieces(text: string): string[] {
  const escaped = new Map<number, string>();
  for (const match of text.matchAll(ENCODED)) escaped.set(match.index, escape(match[0]));
  let at = 0;
  return Array.from(text, (character) => {
    const piece = escaped.get(at) ?? character;
    at += character.length;
    return piece;
  });
}

/** The text encoded, cut to at most `max` characters of output with a closing `…` when it is cut. */
export function encodeWithin(text: string, max: number): string {
  const encoded = encodeForTerminal(text);
  if (encoded.length <= max) return encoded;
  return `${fitting(pieces(text), Math.max(0, max - 1)).join("")}…`;
}

/** The leading pieces that together fit in `max`. */
function fitting(all: readonly string[], max: number): string[] {
  const kept: string[] = [];
  let length = 0;
  for (const piece of all) {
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
  const all = pieces(text);
  const end = fitting([...all].reverse(), Math.max(half, wanted))
    .reverse()
    .join("");
  return `${fitting(all, room - end.length).join("")}…${end}`;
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

/**
 * The segments of a path that stays below the directory it is relative to, or null: for an absolute
 * path, one with a drive letter or a `..` segment (either separator), a NUL or a lone surrogate.
 */
export function relativeSegments(path: string): string[] | null {
  if (/\p{Surrogate}/u.test(path) || path.includes("\0") || /^[\\/]/.test(path)) return null;
  if (path.split(/[\\/]/).includes("..")) return null;
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  const [first] = segments;
  return first === undefined || /^[A-Za-z]:/.test(first) ? null : segments;
}
