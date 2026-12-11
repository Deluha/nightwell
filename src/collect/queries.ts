import { readdirSync, readFileSync } from "node:fs";
import { compareText } from "../model/canonical.ts";
import { RuntimeError } from "../model/errors.ts";

/** The parameter kinds a query header may name; a keyset query takes the page parameters as well. */
export const QUERY_PARAMS = ["role-names", "required-relation", "field-cap"] as const;
export type QueryParams = (typeof QUERY_PARAMS)[number];

/** The relation outside the system catalogs that a query reads, and the columns it reads from it. */
export interface RequiredRelation {
  schema: string;
  relation: string;
  columns: string[];
}

const REQUIRES = /^([a-z_0-9]+)\.([a-z_0-9]+) \(([a-z_0-9]+(?:, [a-z_0-9]+)*)\)$/;

/** Parses a `requires` header value: `<schema>.<relation> (<column>, <column>, ...)`; null when malformed. */
export function parseRequires(value: string): RequiredRelation | null {
  const match = REQUIRES.exec(value);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
  return { schema: match[1], relation: match[2], columns: match[3].split(", ") };
}

export interface ShippedQuery {
  name: string;
  purpose: string;
  minServerVersion: number;
  page: "keyset" | "single";
  deparse: boolean;
  params: QueryParams | null;
  /** Set when the query reads a relation outside pg_catalog: the collector checks it first. */
  requires: RequiredRelation | null;
  sql: string;
}

const QUERIES_DIR = new URL("../../queries/", import.meta.url);
const HEADER_LINE = /^-- ([a-z-]+): (.*)$/;
const KEYS = [
  "query",
  "purpose",
  "min-server-version",
  "page",
  "deparse",
  "params",
  "requires",
] as const;

// Only the objects `loadQueries` reads from the package's own files are accepted by the session, so
// no other text reaches a database.
const shipped = new WeakSet<ShippedQuery>();

export function isShippedQuery(value: unknown): value is ShippedQuery {
  return typeof value === "object" && value !== null && shipped.has(value as ShippedQuery);
}

function malformed(file: string, why: string): never {
  throw new RuntimeError(
    `The shipped query file ${file} is malformed (${why}); reinstall nightwell.`,
  );
}

/** Parses the comment header and keeps the whole file as the statement text; the result is not registered as shipped. */
export function parseQuery(file: string, sql: string): ShippedQuery {
  const header = new Map<string, string>();
  for (const line of sql.split("\n")) {
    if (line.trim() === "") break;
    const match = HEADER_LINE.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) malformed(file, "header line");
    if (!(KEYS as readonly string[]).includes(match[1]) || header.has(match[1])) {
      malformed(file, "header key");
    }
    header.set(match[1], match[2]);
  }
  const need = (key: string): string => header.get(key) ?? malformed(file, `missing ${key}`);
  const name = need("query");
  if (name !== file.replace(/\.sql$/, "")) malformed(file, "name differs from file");
  const version = Number(need("min-server-version"));
  if (!Number.isInteger(version) || version <= 0) malformed(file, "min-server-version");
  const page = need("page");
  if (page !== "keyset" && page !== "single") malformed(file, "page");
  const deparse = need("deparse");
  if (deparse !== "true" && deparse !== "false") malformed(file, "deparse");
  const params = header.get("params") ?? null;
  if (params !== null && !(QUERY_PARAMS as readonly string[]).includes(params)) {
    malformed(file, "params");
  }
  const requiresText = header.get("requires");
  const requires = requiresText === undefined ? null : parseRequires(requiresText);
  if (requiresText !== undefined && requires === null) malformed(file, "requires");
  const query: ShippedQuery = {
    name,
    purpose: need("purpose"),
    minServerVersion: version,
    page,
    deparse: deparse === "true",
    params: params as QueryParams | null,
    requires,
    sql,
  };
  return query;
}

let cache: readonly ShippedQuery[] | undefined;

/** Every query file of the package, sorted by name. */
export function loadQueries(): readonly ShippedQuery[] {
  cache ??= readdirSync(QUERIES_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => {
      const query = parseQuery(file, readFileSync(new URL(file, QUERIES_DIR), "utf8"));
      shipped.add(query);
      return query;
    });
  return cache;
}

/** Everything the collector may read, from `queries/allow-list.json` and the deny-list's exceptions. */
export interface ReadList {
  /** Sorted by name. `deny_list_exception` marks a relation the deny-list admits for named columns only. */
  relations: { relation: string; columns: string[]; deny_list_exception: boolean }[];
  functions: { name: string; args: string[] }[];
  value_functions: string[];
  settings: string[];
}

/** The shape of `queries/allow-list.json`. */
export interface AllowList {
  /** Each relation, schema-qualified, with exactly the columns the queries read. */
  relations: Record<string, string[]>;
  /** Each function, schema-qualified, with its argument types; the count is what is checked. */
  functions: { name: string; args: string[] }[];
  /** The SQL value functions a query may use, written by their SQL names; the query checker (`scripts/checkers/queries.ts`) maps the parser's names to them. */
  value_functions: string[];
  /** The settings `current_setting` may read. */
  settings: string[];
  /** Schema-qualified type names a query may cast to. */
  types: string[];
}

/** The shape of `queries/deny-list.json`. */
export interface DenyList {
  /** Qualified relation names and simple globs; they win over the allow-list. */
  relations: string[];
  functions: string[];
  /** A denied relation a query may read, only through the columns listed here. */
  exceptions: { relation: string; columns: string[] }[];
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readJson(file: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(new URL(file, QUERIES_DIR), "utf8"));
    if (isRecord(value)) return value;
  } catch {
    // Reported below with the other malformed cases.
  }
  return malformed(file, "not a JSON object");
}

/** The allow-list and the deny-list's exceptions, as the one list of what a scan reads. */
export function loadReadList(): ReadList {
  const allow = readJson("allow-list.json");
  const deny = readJson("deny-list.json");
  const { relations, functions, value_functions: valueFunctions, settings } = allow;
  const exceptions = deny["exceptions"];
  if (
    !isRecord(relations) ||
    !Object.values(relations).every(isStrings) ||
    !Array.isArray(functions) ||
    !functions.every(
      (fn) => isRecord(fn) && typeof fn["name"] === "string" && isStrings(fn["args"]),
    ) ||
    !isStrings(valueFunctions) ||
    !isStrings(settings)
  ) {
    return malformed("allow-list.json", "shape");
  }
  if (
    !Array.isArray(exceptions) ||
    !exceptions.every((entry) => isRecord(entry) && typeof entry["relation"] === "string")
  ) {
    return malformed("deny-list.json", "shape");
  }
  const excepted = new Set(
    exceptions.map((entry) => (entry as DenyList["exceptions"][number]).relation),
  );
  return {
    relations: Object.keys(relations)
      .sort()
      .map((relation) => ({
        relation,
        columns: [...((relations as AllowList["relations"])[relation] ?? [])].sort(),
        deny_list_exception: excepted.has(relation),
      })),
    functions: (functions as AllowList["functions"])
      .map(({ name, args }) => ({ name, args: [...args] }))
      .sort((a, b) => compareText(a.name, b.name) || a.args.length - b.args.length),
    value_functions: [...valueFunctions].sort(),
    settings: [...settings].sort(),
  };
}
