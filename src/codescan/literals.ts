// What the literals of a source hold of what the loaded rules look for. It runs in the parse worker:
// what leaves it is the pack's own pattern and a place, never a literal, a part of one or its length
// (R9).
import type * as t from "@babel/types";
import { globMatches } from "../engine/match.ts";
import { MAX_ARGUMENT_LENGTH, type LiteralPatterns } from "./facts.ts";

/** Stands for the `${...}` of a template: any text. No pattern writes it. */
const HOLE = "\uFFFF";

/** A scheme of letters, holes and further `:` parts, as in `jdbc:postgresql:`, then `//`. */
const SCHEME = /^[A-Za-z\uFFFF][A-Za-z0-9+.:\uFFFF-]{0,62}(?<=[:\uFFFF])\/\//;
/** A text that is a host name and nothing else. */
const HOST_NAME = /^[A-Za-z0-9_\uFFFF-]+(?:\.[A-Za-z0-9_\uFFFF-]+)+$/;
/** One `key=value` of a keyword connection string, with what parts it from the one before. */
const KEYWORD_PAIR = /[\s;]*([A-Za-z_]+)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|([^\s';]*))(?=[\s;]|$)/y;
/** No DNS name is longer. */
const MAX_HOST_LENGTH = 253;

export interface LiteralMatch {
  hosts: string[];
  paths: string[];
  prefixes: string[];
}

/** The text of a string or template; null for another node and for one too long to be looked at. */
export function patternText(node: t.Node): string | null {
  let text: string;
  if (node.type === "StringLiteral") text = node.value;
  else if (node.type === "TemplateLiteral") {
    text = node.quasis.map(({ value }) => value.cooked ?? value.raw).join(HOLE);
  } else return null;
  return text.length > MAX_ARGUMENT_LENGTH ? null : text;
}

/** The host of an authority, without user, password and port. */
function hostOf(authority: string): string {
  const after = authority.slice(authority.lastIndexOf("@") + 1);
  if (after.startsWith("[")) return after.slice(0, after.indexOf("]") + 1);
  const port = after.indexOf(":");
  return port === -1 ? after : after.slice(0, port);
}

/** The `host` of a text that is `key=value` pairs from its start up to it. */
function keywordHost(text: string): string | null {
  KEYWORD_PAIR.lastIndex = 0;
  for (let pair = KEYWORD_PAIR.exec(text); pair !== null; pair = KEYWORD_PAIR.exec(text)) {
    const [, key = "", quoted, bare] = pair;
    if (key.toLowerCase() === "host") return quoted ?? bare ?? null;
  }
  return null;
}

/** The hosts a text names, lower-cased, and the path it holds. */
function partsOf(text: string): { hosts: string[]; path: string | null } {
  const hosts: string[] = [];
  let path: string | null = null;
  const scheme = SCHEME.exec(text)?.[0];
  if (scheme !== undefined) {
    const rest = text.slice(scheme.length);
    const end = rest.search(/[/?#]/);
    hosts.push(hostOf(end === -1 ? rest : rest.slice(0, end)));
    if (end !== -1 && rest[end] === "/") path = rest.slice(end);
  } else if (text.startsWith("/")) {
    path = text;
  } else if (text.startsWith(HOLE) && /^\uFFFF+\//.test(text)) {
    path = text.slice(text.indexOf("/"));
  } else if (text.length <= MAX_HOST_LENGTH && HOST_NAME.test(text)) {
    hosts.push(text);
  }
  const keyword = keywordHost(text);
  if (keyword !== null) hosts.push(keyword);
  const usable = hosts.filter((host) => host !== "" && host.length <= MAX_HOST_LENGTH);
  return { hosts: usable.map((host) => host.toLowerCase()), path };
}

/** Whether `path` is the pattern's path or goes on after it with `/`, `?` or `#`. */
function under(path: string, pattern: string): boolean {
  if (!path.startsWith(pattern)) return false;
  const next = path[pattern.length];
  return next === undefined || pattern.endsWith("/") || "/?#".includes(next);
}

/** The patterns a text holds; null when it holds none. */
export function matchLiteral(text: string, patterns: LiteralPatterns): LiteralMatch | null {
  const { hosts, path } = partsOf(text);
  const found: LiteralMatch = {
    hosts: patterns.hosts.filter((pattern) =>
      hosts.some((host) => globMatches(pattern.toLowerCase(), host)),
    ),
    paths: path === null ? [] : patterns.paths.filter((pattern) => under(path, pattern)),
    prefixes: patterns.prefixes.filter((pattern) => text.startsWith(pattern)),
  };
  const none = found.hosts.length + found.paths.length + found.prefixes.length === 0;
  return none ? null : found;
}
