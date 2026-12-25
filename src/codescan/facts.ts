// What the parse worker says about one source: a table of value nodes that refer to each other by
// index, with names already resolved lexically. It is plain data, so that it can be posted between
// threads, and the only source text in it is names, specifiers, directives and string literals up to
// MAX_ARGUMENT_LENGTH (R9).
import type { ValueSpec } from "../model/rule.ts";

export const MAX_NODES = 200_000;
/** Entries of the lists in the table, such as arguments, properties and union values. */
export const MAX_LINKS = 400_000;
export const MAX_DIRECTIVES = 1_000;
/** Ids kept apart in one directive; what follows them stays together as one. */
export const MAX_DIRECTIVE_RULES = 100;
export const MAX_NESTING = 2_000;
/** A longer name or specifier is not kept. */
export const MAX_TEXT_LENGTH = 200;
/** A longer string literal is not kept: what an argument matcher reads; a shown name is far shorter. */
export const MAX_ARGUMENT_LENGTH = 8192;

export const DIRECTIVE = "nightwell-ignore-next-line";

export type NodeId = number;

/** The one node of everything that is not modelled. */
export const UNKNOWN: NodeId = 0;

/** `name` is null when it is computed. */
export interface Member {
  name: string | null;
  value: NodeId;
}

export type ValueShape =
  /** `name` is the imported name, "default" or "*"; "*" is also what `require` gives. */
  | { kind: "import"; specifier: string; name: string; typeOnly: boolean }
  | { kind: "member"; object: NodeId; name: string | null }
  | {
      kind: "call";
      callee: NodeId;
      arguments: NodeId[];
      new: boolean;
      line: number;
      column: number;
      symbol: string | null;
      /** Set when the call is awaited where it is written. */
      awaited?: true;
    }
  | { kind: "function"; parameters: NodeId[]; returns: NodeId[] }
  /** A member whose value is a union of nothing is read through `this` and never assigned here. */
  | {
      kind: "class";
      instance: Member[];
      static: Member[];
      constructorFunction: NodeId | null;
      superclass: NodeId | null;
    }
  | { kind: "object"; properties: Member[]; spreads: NodeId[] }
  | { kind: "parameter" }
  | { kind: "union"; values: NodeId[] }
  | { kind: "string"; text: string }
  /** What the type exported as `name` from `specifier` denotes. */
  | { kind: "instance"; specifier: string; name: string }
  /** What calling or constructing `of` gives, as `ReturnType<>` or a class name says. */
  | { kind: "result"; of: NodeId }
  | { kind: "global"; name: string }
  | { kind: "unknown" };

/**
 * `type` is the node of what an annotation or assertion says the value is. What is reached through it
 * is declared and not seen: the node of an `object` or `function` behind it holds type nodes.
 * `label` is the name the node is read by where that is not part of its shape.
 */
export type ValueNode = ValueShape & { type?: NodeId; label?: string };

export interface Export {
  name: string;
  value: NodeId;
  typeOnly: boolean;
}

/** A name in the space of types, which may also be in `exports`; `value` is a type node. */
export interface TypeExport {
  name: string;
  value: NodeId;
}

export interface Directive {
  line: number;
  rules: string[];
  reason: string | null;
}

/** A place that imports or re-exports: a statement, `import()` or `require` of a literal. */
export interface ImportSite {
  specifier: string;
  typeOnly: boolean;
  line: number;
  /** From 0. */
  column: number;
}

/** What the loaded rules look for in a source. */
export interface LiteralPatterns {
  /** Host globs. */
  hosts: readonly string[];
  paths: readonly string[];
  prefixes: readonly string[];
  /** Request header names, lower-cased. */
  headers: readonly string[];
  /** Names of declared types, one pattern to a value. */
  types: readonly ValueSpec[];
}

export const NO_PATTERNS: LiteralPatterns = {
  hosts: [],
  paths: [],
  prefixes: [],
  headers: [],
  types: [],
};

/** A type the file declares and exports, under the name it exports it by. */
export interface DeclaredType {
  name: string;
  /** Of the declaration. */
  line: number;
  /** From 0. */
  column: number;
}

/** A literal that holds some of the patterns: which ones and where, never its text (R9). */
export interface Literal {
  line: number;
  /** From 0. */
  column: number;
  symbol: string | null;
  hosts: string[];
  paths: string[];
  prefixes: string[];
  /** The looked-for headers of a request the literal is the address of. */
  headers: string[];
}

/** A read of an environment variable by name; its value is nowhere. */
export interface EnvironmentRead {
  variable: string;
  line: number;
  /** From 0. */
  column: number;
  symbol: string | null;
}

export interface FileFacts {
  nodes: ValueNode[];
  exports: Export[];
  types: TypeExport[];
  /** `export * from`, for values and for types. */
  stars: { specifier: string; typeOnly: boolean }[];
  imports: ImportSite[];
  /** What is assigned to `module.exports` or by `export =`. */
  moduleExports: NodeId | null;
  directives: Directive[];
  literals: Literal[];
  environment: EnvironmentRead[];
  /** For each pattern of `types`, the first such declaration it takes, in the order of the file. */
  declared: DeclaredType[];
  /** Set where a specifier or imported name was too long to keep, so that it is not followed. */
  longSpecifier: boolean;
  /** The URLs that were cut before their query or fragment to be kept; an import map may name one. */
  cutSpecifiers: string[];
}

/** What the project's two limits count of what is kept. */
export interface Size {
  /** The entries of the lists of the facts. */
  entries: number;
  /** What the lists within those entries hold. */
  members: number;
}

/** How many members the lists of one node hold. */
function membersOf(node: ValueNode): number {
  switch (node.kind) {
    case "call":
      return node.arguments.length;
    case "function":
      return node.parameters.length + node.returns.length;
    case "class":
      return node.instance.length + node.static.length;
    case "object":
      return node.properties.length + node.spreads.length;
    case "union":
      return node.values.length;
    default:
      return 0;
  }
}

export function sizeOf(facts: FileFacts): Size {
  const { nodes, exports, types, stars, imports, directives } = facts;
  const { literals, environment, declared } = facts;
  const lists = [
    nodes,
    exports,
    types,
    stars,
    imports,
    directives,
    literals,
    environment,
    declared,
  ];
  const entries = lists.reduce((sum, list) => sum + list.length, 0);
  let members = facts.cutSpecifiers.length;
  for (const node of nodes) members += membersOf(node);
  for (const { rules } of directives) members += rules.length;
  for (const { hosts, paths, prefixes, headers } of literals) {
    members += hosts.length + paths.length + prefixes.length + headers.length;
  }
  return { entries, members };
}
