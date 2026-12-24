// Which reads of a source are reads of an environment variable, told after the walk, when every
// value a name can have is known. Runtimes and frameworks give the environment under their own names.
import type { EnvironmentRead, NodeId, ValueNode } from "./facts.ts";

/** A member read by name, a `get` call with a literal, or an import of a name. */
export interface Candidate extends EnvironmentRead {
  /** What the name is read from: a value that may be the environment, or a `.get` callee. */
  from: { member: NodeId } | { get: NodeId } | "import";
}

/** The module specifiers whose imports are the environment itself. */
export const STATIC_ENVIRONMENT = "$env/static/";
const DYNAMIC_ENVIRONMENT = "$env/dynamic/";
const PROCESS_MODULES = new Set(["node:process", "process"]);
/** The globals whose `env` member is the environment. */
const ENVIRONMENT_HOLDERS = new Set(["process", "Bun", "import.meta"]);

/** The nodes a node may be, through unions. */
export type Reach = (id: NodeId) => readonly ValueNode[];

/** Whether the node is the `env` of a runtime or a framework. */
function isEnvironment(node: ValueNode, reach: Reach): boolean {
  if (node.kind === "import") {
    const { specifier, name } = node;
    if (name === "*") return specifier.startsWith(STATIC_ENVIRONMENT);
    const module = specifier.startsWith(DYNAMIC_ENVIRONMENT) || PROCESS_MODULES.has(specifier);
    return name === "env" && module;
  }
  if (node.kind !== "member" || node.name !== "env") return false;
  return reach(node.object).some((holder) => {
    if (holder.kind === "global") return ENVIRONMENT_HOLDERS.has(holder.name);
    if (holder.kind !== "import") return false;
    if (holder.name === "*" && holder.specifier.startsWith(DYNAMIC_ENVIRONMENT)) return true;
    return (
      (holder.name === "*" || holder.name === "default") && PROCESS_MODULES.has(holder.specifier)
    );
  });
}

/** `Deno.env.get`: the only environment that is read by a call. */
function isDenoGet(node: ValueNode, reach: Reach): boolean {
  if (node.kind !== "member" || node.name !== "get") return false;
  return reach(node.object).some(
    (env) =>
      env.kind === "member" &&
      env.name === "env" &&
      reach(env.object).some((holder) => holder.kind === "global" && holder.name === "Deno"),
  );
}

export function environmentReads(
  candidates: readonly Candidate[],
  reach: Reach,
): EnvironmentRead[] {
  return candidates.flatMap(({ from, ...read }) => {
    let is = from === "import";
    if (typeof from === "object") {
      is =
        "member" in from
          ? reach(from.member).some((node) => isEnvironment(node, reach))
          : reach(from.get).some((node) => isDenoGet(node, reach));
    }
    return is ? [read] : [];
  });
}
