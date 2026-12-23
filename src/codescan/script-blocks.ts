// Cuts the script blocks out of Vue, Svelte and Astro files with a linear scan of tags and comments.
// Stated limits: expressions in templates are not read, so a script tag written inside one (a string
// in `{...}` or `{{...}}`) can be taken as a tag; Astro's frontmatter ends at the first line that is
// `---`, even one inside a template literal; a tag name is matched whatever its case.
import {
  baseName,
  directoryOf,
  joinProjectPath,
  parsed,
  refused,
  stringEnd,
  TOO_LARGE,
  tooLarge,
  type Parsed,
} from "./input.ts";

export const MAX_BLOCKS = 1000;
export const MAX_ATTRIBUTES = 100;

/** Where something starts, in the terms a parser takes: `startIndex`, `startLine`, `startColumn`. */
export interface Position {
  offset: number;
  /** From 1. */
  line: number;
  /** From 0. */
  column: number;
}

export type ScriptLanguage = "js" | "jsx" | "ts" | "tsx";
export type ScriptKind = "script" | "setup" | "module" | "instance" | "frontmatter";

export interface ScriptBlock {
  kind: ScriptKind;
  language: ScriptLanguage;
  content: string;
  /** Of the first character of `content` in the file. */
  start: Position;
}

export interface ScriptBlocks {
  blocks: ScriptBlock[];
  /** Tags with `src`; the path is null when it is not a relative path inside the project. */
  external: { start: Position; path: string | null }[];
  /** Tags whose `type` or `lang` is not JavaScript or TypeScript. */
  skipped: Position[];
  /** Those of `skipped` that are code, told by a `lang` that is not read; the others hold data. */
  otherLanguages: Position[];
  /** Where a tag, comment or block opens that never closes; what follows it was not read. */
  unterminated: Position | null;
}

type Dialect = "vue" | "svelte" | "astro";

const LANGUAGES = new Map<string, ScriptLanguage>([
  ["js", "js"],
  ["javascript", "js"],
  ["jsx", "jsx"],
  ["ts", "ts"],
  ["typescript", "ts"],
  ["tsx", "tsx"],
]);
const SCRIPT_TYPES = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
]);
/** Elements whose content is text, so that a tag written there is not one. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title"]);

// Line terminators as a JavaScript parser counts them. Offsets are asked for in increasing order.
function locator(text: string): (offset: number) => Position {
  let at = 0;
  let line = 1;
  let lineStart = 0;
  return (offset) => {
    for (; at < offset; at++) {
      const code = text.charCodeAt(at);
      if (
        code === 10 ||
        code === 0x2028 ||
        code === 0x2029 ||
        (code === 13 && text.charCodeAt(at + 1) !== 10)
      ) {
        line++;
        lineStart = at + 1;
      }
    }
    return { offset, line, column: offset - lineStart };
  };
}

interface Tag {
  name: string;
  attributes: Map<string, string>;
  selfClosing: boolean;
  end: number;
}

const isSpace = (char: string): boolean => /\s/.test(char);

// Past a `{...}` value, braces counted outside strings.
function braceEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === '"' || char === "'" || char === "`") i = stringEnd(text, i) - 1;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return i + 1;
  }
  return text.length;
}

/**
 * The tag that opens at `start`; "open" when the file ends inside it, and the index of a further `<`
 * when it turns out not to be a tag.
 */
function readTag(text: string, start: number): Tag | "open" | number {
  let i = start + 1;
  while (i < text.length && !/[\s/><]/.test(text.charAt(i))) i++;
  const tag: Tag = {
    name: text.slice(start + 1, i).toLowerCase(),
    attributes: new Map(),
    selfClosing: false,
    end: 0,
  };
  while (i < text.length) {
    const char = text.charAt(i);
    if (char === ">") {
      tag.end = i + 1;
      tag.selfClosing = text.charAt(i - 1) === "/";
      return tag;
    }
    if (char === "<") return i;
    if (char === "{") {
      i = braceEnd(text, i);
      continue;
    }
    if (isSpace(char) || char === "/" || char === "=") {
      i++;
      continue;
    }
    const nameStart = i;
    while (i < text.length && !/[\s/>=<]/.test(text.charAt(i))) i++;
    const name = text.slice(nameStart, i).toLowerCase();
    let next = i;
    while (next < text.length && isSpace(text.charAt(next))) next++;
    let value = "";
    if (text.charAt(next) === "=") {
      i = next + 1;
      while (i < text.length && isSpace(text.charAt(i))) i++;
      const quote = text.charAt(i);
      if (quote === '"' || quote === "'") {
        const close = text.indexOf(quote, i + 1);
        if (close === -1) return "open";
        value = text.slice(i + 1, close);
        i = close + 1;
      } else if (quote === "{") {
        const end = braceEnd(text, i);
        value = text.slice(i, end);
        i = end;
      } else {
        const valueStart = i;
        while (i < text.length && !/[\s>]/.test(text.charAt(i))) i++;
        value = text.slice(valueStart, i);
      }
    }
    if (tag.attributes.size < MAX_ATTRIBUTES && !tag.attributes.has(name)) {
      tag.attributes.set(name, value);
    }
  }
  return "open";
}

/** The `<` of the closing tag, or -1. */
function closingTag(text: string, from: number, name: string): number {
  for (let at = text.indexOf("</", from); at !== -1; at = text.indexOf("</", at + 2)) {
    const after = at + 2 + name.length;
    if (
      text.slice(at + 2, after).toLowerCase() === name &&
      /^[\s/>]/.test(text.slice(after, after + 1))
    ) {
      return at;
    }
  }
  return -1;
}

function languageOf(tag: Tag, dialect: Dialect): ScriptLanguage | null {
  const type = tag.attributes.get("type");
  if (type !== undefined && !SCRIPT_TYPES.has(type.trim().toLowerCase())) return null;
  const lang = tag.attributes.get("lang");
  if (lang !== undefined && lang !== "") return LANGUAGES.get(lang.toLowerCase()) ?? null;
  // Astro processes a script of its own as TypeScript, and leaves an inline one as it is.
  return dialect === "astro" && !tag.attributes.has("is:inline") ? "ts" : "js";
}

function kindOf(tag: Tag, dialect: Dialect): ScriptKind {
  if (dialect === "vue") return tag.attributes.has("setup") ? "setup" : "script";
  if (dialect === "astro") return "script";
  const isModule = tag.attributes.has("module") || tag.attributes.get("context") === "module";
  return isModule ? "module" : "instance";
}

/** The frontmatter's content bounds, "open" when it never closes, null when there is none. */
function frontmatter(text: string): { from: number; to: number; after: number } | "open" | null {
  let from = -1;
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end).trim();
    if (from !== -1 && line === "---" && text.startsWith("---", start)) {
      return { from, to: start, after: end };
    }
    if (from === -1 && line !== "") {
      // Only blank lines and a byte-order mark may come before the opening fence.
      if (line !== "---") return null;
      from = end + 1;
    }
    start = end + 1;
  }
  return from === -1 ? null : "open";
}

function scan(text: string, path: string, dialect: Dialect): Parsed<ScriptBlocks> {
  const result: ScriptBlocks = {
    blocks: [],
    external: [],
    skipped: [],
    otherLanguages: [],
    unterminated: null,
  };
  const position = locator(text);
  const stop = (offset: number): Parsed<ScriptBlocks> => {
    result.unterminated = position(offset);
    return parsed(result);
  };
  let from = 0;
  if (dialect === "astro") {
    const front = frontmatter(text);
    if (front === "open") return stop(0);
    if (front !== null) {
      result.blocks.push({
        kind: "frontmatter",
        language: "ts",
        content: text.slice(front.from, front.to),
        start: position(front.from),
      });
      from = front.after;
    }
  }
  let found = 0;
  let at = text.indexOf("<", from);
  while (at !== -1) {
    if (text.startsWith("<!--", at)) {
      const close = text.indexOf("-->", at + 4);
      if (close === -1) return stop(at);
      at = text.indexOf("<", close + 3);
      continue;
    }
    // Closing tags, doctypes and a bare `<` open nothing.
    if (!/^[A-Za-z]$/.test(text.charAt(at + 1))) {
      at = text.indexOf("<", at + 1);
      continue;
    }
    const tag = readTag(text, at);
    if (tag === "open") return stop(at);
    if (typeof tag === "number") {
      at = tag;
      continue;
    }
    let next = tag.end;
    let close = -1;
    if (RAW_TEXT.has(tag.name) && !tag.selfClosing) {
      close = closingTag(text, tag.end, tag.name);
      if (close === -1) return stop(at);
      next = close + 2;
    }
    if (tag.name === "script") {
      if (++found > MAX_BLOCKS) return refused("it has too many script blocks");
      const src = tag.attributes.get("src");
      const language = languageOf(tag, dialect);
      if (language === null) {
        const skipped = position(at);
        result.skipped.push(skipped);
        const lang = tag.attributes.get("lang")?.toLowerCase();
        if (lang !== undefined && lang !== "" && !LANGUAGES.has(lang)) {
          result.otherLanguages.push(skipped);
        }
      } else if (src !== undefined) {
        const relative = /^\.{1,2}\//.test(src) ? joinProjectPath(directoryOf(path), src) : null;
        result.external.push({ start: position(at), path: relative });
      } else if (close !== -1) {
        result.blocks.push({
          kind: kindOf(tag, dialect),
          language,
          content: text.slice(tag.end, close),
          start: position(tag.end),
        });
      }
    }
    at = text.indexOf("<", next);
  }
  return parsed(result);
}

/** The script blocks of a `.vue`, `.svelte` or `.astro` file, told apart by its name. */
export function readScriptBlocks(text: string, path: string): Parsed<ScriptBlocks> {
  if (tooLarge(text)) return refused(TOO_LARGE);
  const extension = /\.(vue|svelte|astro)$/i.exec(baseName(path))?.[1]?.toLowerCase();
  if (extension === undefined) return refused("it is not a component file");
  return scan(text, path, extension as Dialect);
}
