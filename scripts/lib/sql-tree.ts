// What the query checkers share about the syntax tree a PostgreSQL parser produces: reading its
// nodes, walking it, and the constructs no checked query may contain.
export type Tree = Record<string, unknown>;

export const isTree = (value: unknown): value is Tree =>
  typeof value === "object" && value !== null;
export const text = (value: unknown): string => (typeof value === "string" ? value : "");
export const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? (value as unknown[]) : [];

/** The parts of a (possibly qualified) name node list; a part that is not a string reads as `?`. */
export const names = (parts: unknown): string[] =>
  list(parts).map((part) =>
    isTree(part) && isTree(part["String"]) ? text(part["String"]["sval"]) : "?",
  );

/** Calls `visit` with every key and value of every node below `root`, parents first. */
export function walkTree(root: unknown, visit: (key: string, value: unknown) => void): void {
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isTree(node)) return;
    for (const [key, value] of Object.entries(node)) {
      visit(key, value);
      walk(value);
    }
  };
  walk(root);
}

const FORBIDDEN_NODES = new Set([
  "InsertStmt",
  "UpdateStmt",
  "DeleteStmt",
  "MergeStmt",
  "RangeTableSample",
]);
/** Where each node kind that applies an operator keeps the operator's name. */
const OPERATOR_FIELDS: Readonly<Record<string, string>> = {
  A_Expr: "name",
  SortBy: "useOp",
  SubLink: "operName",
};
const FORBIDDEN_KEYS = new Set(["intoClause", "lockingClause"]);

/** A node kind that writes or samples. */
export function forbiddenNodeProblem(key: string): string | undefined {
  return FORBIDDEN_NODES.has(key) ? `contains a forbidden construct (${key})` : undefined;
}

/** Operators run code too: only built-in ones (unqualified or `pg_catalog.`) pass. */
export function operatorProblem(key: string, value: unknown): string | undefined {
  const field = OPERATOR_FIELDS[key];
  if (field === undefined || !isTree(value)) return undefined;
  const operator = names(value[field]);
  if (operator.length > 1 && !(operator.length === 2 && operator[0] === "pg_catalog")) {
    return `uses operator '${operator.join(".")}', which is not a built-in operator`;
  }
  return undefined;
}

/** `INTO` and locking clauses. */
export function forbiddenKeyProblem(key: string): string | undefined {
  if (!FORBIDDEN_KEYS.has(key)) return undefined;
  return `contains ${key === "intoClause" ? "INTO" : "a locking clause"}`;
}

/** The statements of a parse result, as `{ stmt }` nodes' inner trees. */
export function statementsOf(parsed: unknown): unknown[] {
  return isTree(parsed)
    ? list(parsed["stmts"]).map((s) => (isTree(s) ? s["stmt"] : undefined))
    : [];
}
