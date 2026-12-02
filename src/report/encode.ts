import { TERMINAL_ACTIVE } from "../model/canonical.ts";

// A backslash is encoded too, so an encoded text cannot be forged by writing an escape by hand.
const ENCODED = new RegExp(`[\\\\${TERMINAL_ACTIVE}]`, "g");

function escape(character: string): string {
  if (character === "\\") return "\\\\";
  const code = character.charCodeAt(0);
  return code < 0x100
    ? `\\x${code.toString(16).padStart(2, "0")}`
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * The one encoding of text read from outside the process for a terminal (R10): every character a
 * terminal acts on, and the backslash, becomes a visible escape such as `\x1b` or `‮`.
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
