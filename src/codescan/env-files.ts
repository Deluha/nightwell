// The names an environment file assigns. A value is passed over where it stands: nothing of a line
// but a name and its place is kept, and nothing here throws with a line in it (R9).
import type { EnvironmentRead } from "./facts.ts";

/** `.env` and `.env.*`, by base name. */
export const ENVIRONMENT_FILE = /^\.env(?:\..*)?$/s;

const ASSIGNMENT = /^[\t ]*(?:export[\t ]+)?([A-Za-z_][A-Za-z0-9_.-]{0,199})[\t ]*=/;
const QUOTES = new Set(['"', "'", "`"]);
/** After how many lines the caller is let in. */
const LINES_BETWEEN_PAUSES = 5_000;

/** A line that assigns nothing and hides nothing: blank, a comment, or a bare name. */
const PASSED_OVER = /^[\t ]*(?:#.*|(?:export[\t ]+)?[A-Za-z_][A-Za-z0-9_.-]*[\t ]*)?$/;
/** What may follow a closing quote. */
const AFTER_VALUE = /^[\t ]*(?:#.*)?$/;

/** Where `text`, from `from`, holds the quote that closes a value, or -1; `\"` does not close. */
function closing(text: string, quote: string, from: number): number {
  for (let at = from; at < text.length; at++) {
    if (quote === '"' && text[at] === "\\") at++;
    else if (text[at] === quote) return at;
  }
  return -1;
}

/** Whether the line ends in an odd number of backslashes: a shell goes on into the next line. */
function continues(line: string): boolean {
  let at = line.length;
  while (line[at - 1] === "\\") at--;
  return (line.length - at) % 2 === 1;
}

export interface EnvironmentNames {
  names: EnvironmentRead[];
  /** True when a value could not be told from what follows it: no name after that is read. */
  stopped: boolean;
}

export async function environmentNames(
  text: string,
  pause: () => Promise<void>,
): Promise<EnvironmentNames> {
  // Without the final line break, so that the last line has none after it.
  const body = text.replace(/^\uFEFF/, "").replace(/(?:\r\n|\r|\n)$/, "");
  const lines = body.split(/\r\n|\r|\n/);
  const found: EnvironmentRead[] = [];
  // Past a stop, a line may be part of a value, which may be a secret (R9).
  const stop = { names: found, stopped: true };
  let next = 0;
  for (let index = 0; index < lines.length; index++) {
    if (index >= next) {
      await pause();
      next = index + LINES_BETWEEN_PAUSES;
    }
    const line = lines[index] ?? "";
    // Some readers start a new line at these two.
    if (/[\u2028\u2029]/.test(line)) return stop;
    const assigned = ASSIGNMENT.exec(line);
    const [before, variable] = assigned ?? [];
    if (before === undefined || variable === undefined) {
      if (PASSED_OVER.test(line)) continue;
      return stop;
    }
    // The name is the last thing before the `=`.
    const column = before.lastIndexOf(variable);
    found.push({ variable, line: index + 1, column, symbol: null });
    let value = line.slice(before.length).trimStart();
    const quote = value[0] ?? "";
    if (!QUOTES.has(quote)) {
      // A shell reads the next line as part of the value; other readers read a name in it.
      if (index + 1 < lines.length && continues(line)) return stop;
      continue;
    }
    let at = closing(value, quote, 1);
    while (at === -1 && index + 1 < lines.length) {
      value = lines[++index] ?? "";
      at = closing(value, quote, 0);
    }
    // Some readers take a quote after any backslash as escaped, after two of them too.
    if (at === -1 || value[at - 1] === "\\" || !AFTER_VALUE.test(value.slice(at + 1))) return stop;
  }
  return { names: found, stopped: false };
}
