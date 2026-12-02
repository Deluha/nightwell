import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";
import { InputFormatError } from "../model/errors.ts";

// Rule files are a few kilobytes; the cap keeps a hostile file inside the parse-time limit.
export const MAX_YAML_BYTES = 256 * 1024;
export const MAX_YAML_SIZE_TEXT = "256 KiB";
export const MAX_YAML_DEPTH = 32;

// A cheap guard before parsing: the parser is slow on a megabyte of open brackets. It skips comments
// and quoted scalars and only has to be right for files that nest flow collections deeply.
function flowDepthExceeds(text: string, limit: number): boolean {
  let depth = 0;
  let quote: string | null = null;
  let previous = "\n";
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (quote !== null) {
      if (char === "\\" && quote === '"') i++;
      else if (char === quote) quote = null;
    } else if (char === "#" && /[\s]/.test(previous)) {
      while (i + 1 < text.length && text.charAt(i + 1) !== "\n") i++;
    } else if ((char === '"' || char === "'") && /[\s:,[{?-]/.test(previous)) {
      quote = char;
    } else if (char === "[" || char === "{") {
      if (++depth > limit) return true;
    } else if (char === "]" || char === "}") {
      depth = Math.max(0, depth - 1);
    }
    if (!/[ \t]/.test(char)) previous = char;
    else if (previous !== "\n") previous = " ";
  }
  return false;
}

// Collection depth, walked without recursion; an alias is refused wherever it appears.
function checkShape(root: unknown, text: string): string | null {
  const stack: { node: unknown; depth: number }[] = [{ node: root, depth: 0 }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { node, depth } = next;
    if (isAlias(node)) return "it uses an alias";
    if (isPair(node)) {
      if (isMap(node.key) || isSeq(node.key)) return "a key is not a plain value";
      stack.push({ node: node.key, depth }, { node: node.value, depth });
    } else if (isMap(node) || isSeq(node)) {
      if (depth + 1 > MAX_YAML_DEPTH) return `it nests deeper than ${MAX_YAML_DEPTH} levels`;
      if (isMap(node)) {
        // The parser's own check compares every pair with every other, which is quadratic.
        const seen = new Set<string>();
        for (const pair of node.items) {
          if (!isScalar(pair.key)) continue;
          const key = String(pair.key.value);
          if (seen.has(key)) return `DUPLICATE_KEY ${positionText(text, pair.key.range?.[0] ?? 0)}`;
          seen.add(key);
        }
      }
      for (const item of node.items) stack.push({ node: item, depth: depth + 1 });
    } else if (!isScalar(node) && node !== null && node !== undefined) {
      return "its structure is not supported";
    }
  }
  return null;
}

function positionText(text: string, offset: number): string {
  const before = text.slice(0, offset);
  return `at line ${before.split("\n").length}, column ${offset - before.lastIndexOf("\n")}`;
}

function fail(file: string, reason: string, problems: string[] = []): never {
  // The file name is encoded; nothing read from the file itself is ever quoted.
  throw new InputFormatError(
    `${JSON.stringify(file)} is not valid YAML: ${reason}.`,
    file,
    problems,
  );
}

/**
 * Parses one YAML document of the 1.2 core schema: no aliases, no custom tags, unique keys, at most
 * 256 KiB and 32 levels of nesting. Any failure is an `InputFormatError` that names the file and the
 * position but never the text.
 */
export function parseYaml(text: string, file: string): unknown {
  if (Buffer.byteLength(text, "utf8") > MAX_YAML_BYTES)
    fail(file, `the file is over ${MAX_YAML_SIZE_TEXT}`);
  if (flowDepthExceeds(text, MAX_YAML_DEPTH)) {
    fail(file, `it nests deeper than ${MAX_YAML_DEPTH} levels`);
  }
  let document;
  try {
    document = parseDocument(text, {
      version: "1.2",
      schema: "core",
      uniqueKeys: false,
      // Position decoration costs time per error; one position is worked out below.
      prettyErrors: false,
      customTags: [],
    });
  } catch {
    return fail(file, "the parser stopped");
  }
  const [error] = [...document.errors, ...document.warnings];
  if (error !== undefined) {
    const [start] = error.pos;
    fail(
      file,
      `${error.code} ${positionText(text, start)}`,
      [...document.errors, ...document.warnings].map((e) => e.code),
    );
  }
  const reason = checkShape(document.contents, text);
  if (reason !== null) fail(file, reason);
  return document.toJS({ maxAliasCount: 0 });
}
