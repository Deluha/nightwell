// The text of one configuration file as a tree of its tables. It runs in the parser worker. A reason
// is fixed wording: a parser's message quotes the file, which holds secrets (R9).
import { parse } from "smol-toml";
import type { ConfigFormat } from "../model/rule.ts";
import {
  MAX_DEPTH,
  MAX_ENTRIES,
  parsed,
  readJson,
  refused,
  tooLarge,
  TOO_LARGE,
  type Parsed,
} from "./input.ts";

/** A table is a Map, so that any key is ordinary data. A number or a date is null: none is used. */
export type ConfigValue = string | boolean | null | ConfigValue[] | ConfigTable;
export type ConfigTable = Map<string, ConfigValue>;

const TOO_DEEP = `it nests deeper than ${MAX_DEPTH} levels`;
const TOO_MANY = "it has too many entries";

function tree(document: unknown): Parsed<ConfigTable> {
  let entries = 0;
  const problems = new Set<string>();
  const value = (node: unknown, depth: number): ConfigValue => {
    if (++entries > MAX_ENTRIES) problems.add(TOO_MANY);
    if (depth > MAX_DEPTH) problems.add(TOO_DEEP);
    if (typeof node === "string" || typeof node === "boolean") return node;
    if (problems.size > 0 || typeof node !== "object" || node === null) return null;
    if (Array.isArray(node)) return node.map((one) => value(one, depth + 1));
    if (node instanceof Date) return null;
    return new Map(Object.entries(node).map(([key, one]) => [key, value(one, depth + 1)]));
  };
  const root = value(document, 0);
  const [problem] = problems;
  if (problem !== undefined) return refused(problem);
  return root instanceof Map ? parsed(root) : refused("it is not a table");
}

/** `json` is strict; `jsonc` also allows comments and trailing commas. */
export function readConfigText(text: string, format: ConfigFormat): Parsed<ConfigTable> {
  if (format !== "toml") {
    const read = readJson(text, { comments: format === "jsonc" });
    return read.ok ? tree(read.value) : read;
  }
  if (tooLarge(text)) return refused(TOO_LARGE);
  let document: unknown;
  try {
    const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
    // An integer over 2^53 is no reason to lose the file.
    document = parse(body, { maxDepth: MAX_DEPTH, integersAsBigInt: "asNeeded" });
  } catch {
    return refused("it is not valid TOML");
  }
  return tree(document);
}
