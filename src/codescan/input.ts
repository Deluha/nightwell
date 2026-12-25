// What every text parser of the code scan shares: its result, its caps, the JSON reader and
// project-relative paths. A reason is fixed wording and never repeats text of the file (R9).
import { DEFAULT_MAX_DEPTH } from "../model/validate.ts";
import { MAX_FILE_BYTES, MAX_LOCKFILE_BYTES } from "./walk.ts";

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

export const MAX_ENTRIES = 200_000;
// Real lockfiles hold one counted entry per about 30 to 55 bytes, so `MAX_ENTRIES` would refuse one
// from about 6 MiB, and a dense one, as a bun.lock, meets this cap at about 14 MiB, before its byte
// limit.
export const MAX_LOCKFILE_ENTRIES = 500_000;
export const MAX_DEPTH = DEFAULT_MAX_DEPTH;
export const TOO_MANY_ENTRIES = "it has too many entries";

export function refused(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

export function parsed<T>(value: T): Parsed<T> {
  return { ok: true, value };
}

/** The limits in force for one text. */
export interface TextLimits {
  bytes: number;
  entries: number;
}
const FILE_LIMITS: TextLimits = { bytes: MAX_FILE_BYTES, entries: MAX_ENTRIES };
export const LOCKFILE_LIMITS: TextLimits = {
  bytes: MAX_LOCKFILE_BYTES,
  entries: MAX_LOCKFILE_ENTRIES,
};

export function tooLarge(text: string, bytes = MAX_FILE_BYTES): boolean {
  return text.length > bytes || Buffer.byteLength(text, "utf8") > bytes;
}

export const overLimit = (bytes: number): string => `the file is over ${bytes / (1024 * 1024)} MiB`;
export const TOO_LARGE = overLimit(MAX_FILE_BYTES);

/** The index after the string that opens at `start`, or the text's length when it never closes. */
export function stringEnd(text: string, start: number): number {
  const quote = text.charAt(start);
  for (let i = start + 1; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === "\\") i++;
    else if (char === quote) return i + 1;
  }
  return text.length;
}

/** Replaces `//` and block comments with blanks, leaving strings (in the given quotes) alone. */
export function blankComments(text: string, quotes = '"'): string | null {
  const parts: string[] = [];
  let copied = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (quotes.includes(char)) {
      i = stringEnd(text, i) - 1;
      continue;
    }
    if (char !== "/") continue;
    const next = text.charAt(i + 1);
    if (next !== "/" && next !== "*") continue;
    let end: number;
    if (next === "/") {
      const newline = text.indexOf("\n", i + 2);
      end = newline === -1 ? text.length : newline;
    } else {
      const close = text.indexOf("*/", i + 2);
      if (close === -1) return null;
      end = close + 2;
    }
    parts.push(text.slice(copied, i), " ");
    copied = end;
    i = end - 1;
  }
  parts.push(text.slice(copied));
  return parts.join("");
}

// Counts nesting and entries without parsing, and with `lenient` drops trailing commas.
function inspect(text: string, lenient: boolean, maxEntries: number): Parsed<string> {
  const parts: string[] = [];
  let copied = 0;
  let depth = 0;
  let entries = 0;
  let previous = "";
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (/\s/.test(char)) continue;
    if (char === '"') {
      i = stringEnd(text, i) - 1;
    } else if (char === "{" || char === "[") {
      if (++depth > MAX_DEPTH) return refused(`it nests deeper than ${MAX_DEPTH} levels`);
      entries++;
    } else if (char === "}" || char === "]") {
      depth--;
    } else if (char === ",") {
      entries++;
      if (lenient && !["", "{", "[", ","].includes(previous)) {
        let next = i + 1;
        while (next < text.length && /\s/.test(text.charAt(next))) next++;
        if (text.charAt(next) === "}" || text.charAt(next) === "]") {
          parts.push(text.slice(copied, i));
          copied = i + 1;
        }
      }
    }
    if (entries > maxEntries) return refused(TOO_MANY_ENTRIES);
    previous = char;
  }
  parts.push(text.slice(copied));
  return parsed(parts.join(""));
}

/** Reads one JSON document; `comments` also allows comments and trailing commas. */
export function readJson(
  text: string,
  options: { comments?: boolean; limits?: TextLimits } = {},
): Parsed<unknown> {
  const { bytes, entries } = options.limits ?? FILE_LIMITS;
  if (tooLarge(text, bytes)) return refused(overLimit(bytes));
  const lenient = options.comments === true;
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const bare = lenient ? blankComments(body) : body;
  if (bare === null) return refused("a comment is not closed");
  const inspected = inspect(bare, lenient, entries);
  if (!inspected.ok) return inspected;
  try {
    return parsed(JSON.parse(inspected.value) as unknown);
  } catch {
    return refused("it is not valid JSON");
  }
}

/** The own members of an object as a Map, so that any key is ordinary data; null for another value. */
export function members(value: unknown): Map<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return new Map(Object.entries(value));
}

export function directoryOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** `relative` seen from a project directory ("" is the root), or null when it leaves the project. */
export function joinProjectPath(directory: string, relative: string): string | null {
  if (relative.startsWith("/") || /^[A-Za-z]:|\\|\0/.test(relative)) return null;
  const segments = directory === "" ? [] : directory.split("/");
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.pop() === undefined) return null;
  }
  return segments.join("/");
}

/** `path` relative to `directory`, or null when it is not inside it. */
export function pathWithin(directory: string, path: string): string | null {
  if (directory === "" || path === directory) return path === directory ? "" : path;
  return path.startsWith(`${directory}/`) ? path.slice(directory.length + 1) : null;
}
