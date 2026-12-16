// Keeps the hosted verification queries inside their rules, on the syntax tree
// a real PostgreSQL parser produces: one SELECT, no write, no locking clause,
// and only relations, functions, types, value functions and settings from the
// lists below, with built-in operators. A change to a list is
// reviewed like the queries themselves.
import type { Problem } from "../lib/problem.ts";
import { VALUE_FUNCTIONS } from "./queries.ts";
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
} from "../lib/sql-tree.ts";

const RELATIONS = new Set([
  "pg_catalog.pg_class",
  "pg_catalog.pg_namespace",
  "pg_catalog.pg_policy",
  "pg_catalog.pg_db_role_setting",
  "pg_catalog.pg_roles",
  "pg_catalog.pg_extension",
  "pg_catalog.pg_proc",
  "pg_catalog.pg_publication",
  "information_schema.tables",
]);
const FUNCTIONS = new Set([
  "count",
  "bool_or",
  "pg_get_expr",
  "has_table_privilege",
  "split_part",
  "unnest",
  "current_setting",
]);
const SETTINGS = new Set([
  "server_version_num",
  "transaction_read_only",
  "default_transaction_read_only",
]);
const TYPES = new Set(["text", "int4", "bool"]);
// Hosted queries may use fewer value functions than the collector vocabulary allows.
const VALUE_FUNCTIONS_ALLOWED = new Set(["current_user"]);

/** Checks the parse result of one query file (the parser's output for its whole text). */
export function checkHostedQuery(file: string, parsed: unknown): Problem[] {
  const problems: Problem[] = [];
  const add = (message: string) => problems.push({ rule: "hosted-query", file, message });

  const statements = statementsOf(parsed);
  const statement = statements[0];
  if (statements.length !== 1 || !isTree(statement) || !("SelectStmt" in statement)) {
    add("must be exactly one SELECT statement");
    return problems;
  }

  walkTree(statement, (key, value) => {
    const forbidden = forbiddenNodeProblem(key);
    if (forbidden !== undefined) add(forbidden);
    // Operators, types and value functions run code too: only built-in ones pass.
    const operator = operatorProblem(key, value);
    if (operator !== undefined) add(operator);
    if ((key === "TypeName" || key === "typeName") && isTree(value)) {
      const type = names(value["names"]);
      const builtIn = type.length === 1 || (type.length === 2 && type[0] === "pg_catalog");
      if (!builtIn || !TYPES.has(type.at(-1) ?? "")) {
        add(`uses type '${type.join(".")}', which is not on the type list`);
      }
    }
    if (
      key === "SQLValueFunction" &&
      isTree(value) &&
      !VALUE_FUNCTIONS_ALLOWED.has(VALUE_FUNCTIONS[text(value["op"])] ?? "")
    ) {
      add(`uses ${text(value["op"])}, which is not on the value-function list`);
    }
    const locking = forbiddenKeyProblem(key);
    if (locking !== undefined) add(locking);
    if (key === "RangeVar" && isTree(value)) {
      const relation = `${text(value["schemaname"])}.${text(value["relname"])}`;
      if (!RELATIONS.has(relation)) add(`reads '${relation}', which is not on the relation list`);
    }
    if (key === "FuncCall" && isTree(value)) {
      const parts = names(value["funcname"]);
      const name = parts.at(-1) ?? "?";
      const qualified = parts.length === 1 || (parts.length === 2 && parts[0] === "pg_catalog");
      if (!qualified || !FUNCTIONS.has(name)) {
        add(`calls '${parts.join(".")}', which is not on the function list`);
      }
      if (name === "current_setting") {
        const argument = list(value["args"])[0];
        const constant = isTree(argument) && isTree(argument["A_Const"]) ? argument["A_Const"] : {};
        const setting = isTree(constant["sval"]) ? text(constant["sval"]["sval"]) : "";
        if (!SETTINGS.has(setting)) add("reads a setting that is not on the setting list");
      }
    }
  });
  return problems;
}
