// The one rule for what text of a scanned project may be shown, wherever it comes from (R9).
import { globMatches } from "./match.ts";
import { containsConnectionString } from "../model/secrets.ts";

/**
 * False for text that holds a connection string, or that matches one of the pack's `key_shapes`: each
 * stands for a key anywhere in the text.
 */
export function mayBeShown(text: string, keyShapes: readonly string[]): boolean {
  // Every form of a connection string holds one of these; a plain name is then not parsed as a URL.
  if (/[:=]/.test(text) && containsConnectionString(text)) return false;
  return !keyShapes.some((glob) => globMatches(glob, text));
}
