// Keeps the collector's catalog queries inside R1, on the syntax tree a real PostgreSQL parser
// produces: one SELECT, no write, no locking clause, no `*`, only schema-qualified relations,
// columns, functions and types from the allow-list, nothing on the deny-list, only built-in
// operators, and only the parameters the query's page mode allows. The lists are data in
// `queries/`; a change to a list is reviewed like the queries themselves.
import { matchesAny } from "../lib/glob.ts";
import type { Problem } from "../lib/problem.ts";
import {
  forbiddenKeyProblem,
  forbiddenNodeProblem,
  isTree,
  list,
  names,
  operatorProblem,
  statementsOf,
  text,
  walkTree,
  type Tree,
} from "../lib/sql-tree.ts";

export interface AllowList {
  /** Each relation, schema-qualified, with exactly the columns the queries read. */
  relations: Record<string, string[]>;
  /** Each function, schema-qualified, with its argument types; the count is what is checked. */
  functions: { name: string; args: string[] }[];
  /** The SQL value functions a query may use, written by their SQL names; `VALUE_FUNCTIONS` maps the parser's names to them. */
  value_functions: string[];
  /** The settings `current_setting` may read. */
  settings: string[];
  /** Schema-qualified type names a query may cast to. */
  types: string[];
}

export interface DenyList {
  /** Qualified relation names and simple globs; they win over the allow-list. */
  relations: string[];
  functions: string[];
}

const RULE = "query";
const HEADER_KEYS = ["query", "purpose", "min-server-version", "page", "deparse"] as const;
const OPTIONAL_HEADER_KEYS = ["params"] as const;
/** The parser's name of each value function a list may allow. */
export const VALUE_FUNCTIONS: Readonly<Record<string, string>> = {
  SVFOP_CURRENT_USER: "current_user",
};
const PARAMETERS = { keyset: [1, 2], "role-names": [1, 2, 3], single: [] as number[] };

/** The checks that need no query: an entry that names a class or a wildcard is not allowed. */
export function checkAllowList(allow: AllowList): Problem[] {
  const problems: Problem[] = [];
  const add = (message: string) =>
    problems.push({ rule: RULE, file: "queries/allow-list.json", message });
  const plain = (value: string) => value !== "" && !value.includes("*") && !value.includes("%");
  for (const [relation, columns] of Object.entries(allow.relations)) {
    if (!/^[a-z_0-9]+\.[a-z_0-9]+$/.test(relation) || !plain(relation)) {
      add(`relation '${relation}' must be one schema-qualified name`);
    }
    if (columns.length === 0 || !columns.every(plain)) {
      add(`relation '${relation}' must list each column by name`);
    }
  }
  for (const fn of allow.functions) {
    if (!/^pg_catalog\.[a-z_0-9]+$/.test(fn.name)) {
      add(`function '${fn.name}' must be one name in pg_catalog`);
    }
  }
  for (const entry of allow.value_functions) {
    if (!Object.values(VALUE_FUNCTIONS).includes(entry)) {
      add(`value function '${entry}' is not one the checker knows`);
    }
  }
  for (const entry of [...allow.value_functions, ...allow.settings, ...allow.types]) {
    if (!plain(entry)) add(`entry '${entry}' must be a plain name`);
  }
  return problems;
}

interface Header {
  values: Map<string, string>;
  /** The text after the header and its blank line. */
  statement: string;
}

function readHeader(file: string, sql: string, add: (message: string) => void): Header {
  const lines = sql.split("\n");
  const values = new Map<string, string>();
  let index = 0;
  for (; index < lines.length && (lines[index] ?? "").startsWith("--"); index++) {
    const match = /^-- ([a-z-]+): (.+)$/.exec(lines[index] ?? "");
    if (match === null) {
      add(`header line ${String(index + 1)} must be '-- key: value'`);
      continue;
    }
    const key = match[1] ?? "";
    if (values.has(key)) add(`header key '${key}' appears twice`);
    values.set(key, match[2] ?? "");
  }
  if (lines[index] !== "") add("the header must be followed by one blank line");
  const statement = lines.slice(index + 1).join("\n");
  if (/^\s*--|\/\*/m.test(statement)) add("the statement must hold no comment");

  for (const key of HEADER_KEYS) {
    if (!values.has(key)) add(`header is missing '${key}'`);
  }
  for (const key of values.keys()) {
    if (
      !(HEADER_KEYS as readonly string[]).includes(key) &&
      !(OPTIONAL_HEADER_KEYS as readonly string[]).includes(key)
    ) {
      add(`header key '${key}' is not known`);
    }
  }
  const name = file.replace(/^.*\//, "").replace(/\.sql$/, "");
  const checks: [string, boolean, string][] = [
    ["query", values.get("query") === name, `the file name '${name}'`],
    [
      "min-server-version",
      /^[1-9]\d{5}$/.test(values.get("min-server-version") ?? ""),
      "a server version number such as 150000",
    ],
    ["page", ["keyset", "single"].includes(values.get("page") ?? ""), "'keyset' or 'single'"],
    ["deparse", ["true", "false"].includes(values.get("deparse") ?? ""), "'true' or 'false'"],
    ["params", !values.has("params") || values.get("params") === "role-names", "'role-names'"],
    ["purpose", (values.get("purpose") ?? "x").trim() !== "", "one line of text"],
  ];
  for (const [key, ok, expected] of checks) {
    if (values.has(key) && !ok) add(`header '${key}' must be ${expected}`);
  }
  return { values, statement };
}

const qualified = (parts: string[]): string => parts.join(".");
const isPgCatalog = (parts: string[]): boolean => parts.length === 2 && parts[0] === "pg_catalog";
const aliasOf = (value: Tree): string => {
  const alias = value["alias"];
  return isTree(alias) ? text(alias["aliasname"]) : "";
};

/**
 * Checks one query file: its text (for the header) and the parser's output for that text. The
 * parse result of a file that does not parse is the caller's problem to report.
 */
export function checkQuery(
  file: string,
  sql: string,
  parsed: unknown,
  allow: AllowList,
  deny: DenyList,
): Problem[] {
  const problems: Problem[] = [];
  const add = (message: string) => problems.push({ rule: RULE, file, message });

  const header = readHeader(file, sql, add);
  const page = header.values.get("page");
  const params = header.values.get("params");

  const statements = statementsOf(parsed);
  const statement = statements[0];
  if (statements.length !== 1 || !isTree(statement) || !isTree(statement["SelectStmt"])) {
    add("must be exactly one SELECT statement");
    return problems;
  }
  const select = statement["SelectStmt"];

  const aliases = new Map<string, string | null>(); // alias -> relation, or null for a subquery or function
  const outputs = new Set<string>();
  const columnRefs: string[][] = [];
  const parameters = new Set<number>();
  const declare = (alias: string, relation: string | null, what: string) => {
    if (alias === "") {
      add(`${what} has no alias`);
    } else if (aliases.has(alias)) {
      add(`alias '${alias}' is used more than once`);
    } else {
      aliases.set(alias, relation);
    }
  };

  walkTree(statement, (key, value) => {
    for (const found of [
      forbiddenNodeProblem(key),
      operatorProblem(key, value),
      forbiddenKeyProblem(key),
    ]) {
      if (found !== undefined) add(found);
    }
    if (key === "A_Star") add("uses '*'");
    if (key === "SQLValueFunction" && isTree(value)) {
      const name = VALUE_FUNCTIONS[text(value["op"])];
      if (name === undefined || !allow.value_functions.includes(name)) {
        add(`uses ${text(value["op"])}, which is not allowed`);
      }
    }
    if (key === "ParamRef" && isTree(value)) parameters.add(Number(value["number"]));
    if (key === "ResTarget" && isTree(value) && typeof value["name"] === "string") {
      outputs.add(value["name"]);
    }
    if ((key === "RangeSubselect" || key === "RangeFunction") && isTree(value)) {
      declare(aliasOf(value), null, key === "RangeSubselect" ? "a subquery" : "a function in FROM");
    }
    if (key === "ColumnRef" && isTree(value)) {
      columnRefs.push(names(value["fields"]));
    }
    if ((key === "TypeName" || key === "typeName") && isTree(value)) {
      const type = names(value["names"]);
      if (!isPgCatalog(type) || !allow.types.includes(qualified(type))) {
        add(`uses type '${qualified(type)}', which is not on the type list`);
      }
    }
    if (key === "RangeVar" && isTree(value)) {
      const schema = text(value["schemaname"]);
      const relation = `${schema}.${text(value["relname"])}`;
      if (schema === "") {
        add(`reads '${text(value["relname"])}', which is not schema-qualified`);
      } else if (matchesAny(relation, deny.relations)) {
        add(`reads '${relation}', which is on the deny-list`);
      } else if (!(relation in allow.relations)) {
        add(`reads '${relation}', which is not on the relation list`);
      }
      declare(aliasOf(value), relation, `relation '${relation}'`);
    }
    if (key === "FuncCall" && isTree(value)) {
      const parts = names(value["funcname"]);
      const name = qualified(parts);
      const args = list(value["args"]);
      if (value["agg_star"] === true) add("uses '*'");
      if (!isPgCatalog(parts)) {
        add(`calls '${name}', which is not schema-qualified with pg_catalog`);
      } else if (matchesAny(name, deny.functions)) {
        add(`calls '${name}', which is on the deny-list`);
      } else if (!allow.functions.some((fn) => fn.name === name)) {
        add(`calls '${name}', which is not on the function list`);
      } else if (
        !allow.functions.some((fn) => fn.name === name && fn.args.length === args.length)
      ) {
        add(
          `calls '${name}' with ${String(args.length)} argument(s), which its entry does not list`,
        );
      }
      if (name === "pg_catalog.current_setting") {
        const argument = args[0];
        const constant = isTree(argument) && isTree(argument["A_Const"]) ? argument["A_Const"] : {};
        const setting = isTree(constant["sval"]) ? text(constant["sval"]["sval"]) : "";
        if (!allow.settings.includes(setting))
          add("reads a setting that is not on the setting list");
      }
    }
  });

  for (const fields of columnRefs) {
    const [first = "", second = "", ...rest] = fields;
    if (fields.length === 1) {
      if (!outputs.has(first)) add(`column '${first}' must be written alias.column`);
    } else if (fields.length === 2 && rest.length === 0) {
      const relation = aliases.get(first);
      if (relation === undefined) {
        add(`column '${first}.${second}' uses an alias the statement does not declare`);
      } else if (relation !== null && !(allow.relations[relation] ?? []).includes(second)) {
        add(`reads column '${second}' of '${relation}', which is not on its column list`);
      }
    } else {
      add(`column '${fields.join(".")}' must be written alias.column`);
    }
  }

  const allowed: number[] =
    page === "keyset"
      ? PARAMETERS[params === "role-names" ? "role-names" : "keyset"]
      : PARAMETERS.single;
  for (const number of parameters) {
    if (!allowed.includes(number))
      add(`uses parameter $${String(number)}, which this query does not take`);
  }
  if (page === "keyset") {
    for (const number of allowed) {
      if (!parameters.has(number)) add(`a keyset query must use parameter $${String(number)}`);
    }
    const first = list(select["targetList"])[0];
    const target = isTree(first) && isTree(first["ResTarget"]) ? first["ResTarget"] : {};
    const casts: true[] = [];
    walkTree(target["val"], (key, value) => {
      if (
        key === "typeName" &&
        isTree(value) &&
        qualified(names(value["names"])) === "pg_catalog.int8"
      )
        casts.push(true);
    });
    if (target["name"] !== "page_key" || casts.length === 0) {
      add("a keyset query must start with the output column page_key, cast to pg_catalog.int8");
    }
    const order = list(select["sortClause"])[0];
    const sortKey = isTree(order) && isTree(order["SortBy"]) ? order["SortBy"]["node"] : undefined;
    const ref =
      isTree(sortKey) && isTree(sortKey["ColumnRef"]) ? names(sortKey["ColumnRef"]["fields"]) : [];
    if (ref.join(".") !== "page_key") add("a keyset query must order its result by page_key first");
  }
  return problems;
}
