import { readdirSync, readFileSync } from "node:fs";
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
