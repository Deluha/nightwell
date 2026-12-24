// The one rule for what text of a scanned project may be shown, wherever it comes from (R9).
import { globMatches } from "./match.ts";
import { containsConnectionString } from "../model/secrets.ts";

const IDENTIFIER = /^#?[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;

/** Whether a name is written as an identifier is: no other text of a project is shown as a name. */
export const isIdentifier = (name: string): boolean => IDENTIFIER.test(name);

/**
 * False for text that holds a connection string, or that matches one of the pack's `key_shapes`: each
 * stands for a key anywhere in the text.
 */
export function mayBeShown(text: string, keyShapes: readonly string[]): boolean {
  // Every form of a connection string holds one of these; a plain name is then not parsed as a URL.
  if (/[:=]/.test(text) && containsConnectionString(text)) return false;
  return !keyShapes.some((glob) => globMatches(glob, text));
}

const MAX_TARGET_LENGTH = 128;
const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\//i;
// Linear: an `@` is tried once, and its domain labels cannot overlap. `@scope/name` has nothing before
// the `@`, and no label of a version ends a domain.
const EMAIL_IN_TEXT = /[^\s@/:]@(?:[\p{L}\p{M}\p{N}-]+\.)+\p{L}{2}/u;

/**
 * The one rule for the literal text of a project that may be shown: a target, a member name, a part of
 * a symbol. Null for text that is too long, holds control characters, a URL, an email address or a
 * connection string, or looks like a key.
 */
export function shownText(text: string, keyShapes: readonly string[]): string | null {
  if (text.length > MAX_TARGET_LENGTH || /\p{Cc}/u.test(text)) return null;
  if (URL_IN_TEXT.test(text) || EMAIL_IN_TEXT.test(text)) return null;
  return mayBeShown(text, keyShapes) ? text : null;
}

/** A key or directory name is one word, hyphens and underscores included, and nothing else is shown. */
const WORD = /^[$\p{ID_Continue}-]+$/u;

export const isPlainWord = (name: string, refuses: (text: string) => boolean): boolean =>
  WORD.test(name) && !refuses(name);
