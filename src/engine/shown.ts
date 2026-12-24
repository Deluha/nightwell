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

/** A key or directory name is one word, hyphens and underscores included, and nothing else is shown. */
const WORD = /^[$\p{ID_Continue}-]+$/u;

export const isPlainWord = (name: string, refuses: (text: string) => boolean): boolean =>
  WORD.test(name) && !refuses(name);
