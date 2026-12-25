// Lexical scopes: which node a name stands for and what is declared where. Values and types are
// separate name spaces, as in TypeScript.
import type * as t from "@babel/types";
import { MAX_TEXT_LENGTH, UNKNOWN, type NodeId } from "./facts.ts";

/** An import is its own node; every other binding is a union that assignments add to. */
export interface Binding {
  id: NodeId;
  imported?: { specifier: string; name: string; typeOnly: boolean };
  /** Declared with `declare const` or `declare let`: the file gives the name no value. */
  ambient?: true;
}

/** A type declared in the file is its node; an imported one is the import. */
export type TypeName = NodeId | NonNullable<Binding["imported"]>;

export class Scope {
  private readonly values = new Map<string, Binding>();
  private readonly types = new Map<string, TypeName>();
  private readonly parent: Scope | null;

  constructor(parent: Scope | null) {
    this.parent = parent;
  }

  child(): Scope {
    return new Scope(this);
  }

  lookup(name: string): Binding | undefined {
    return this.values.get(name) ?? this.parent?.lookup(name);
  }

  has(name: string): boolean {
    return this.values.has(name);
  }

  bind(name: string, binding: Binding): void {
    this.values.set(name, binding);
    if (binding.imported) this.types.set(name, binding.imported);
  }

  /** Declarations of one name in one scope merge, so the first node stays. */
  declareType(name: string, node: () => NodeId): void {
    if (typeof this.types.get(name) !== "number") this.types.set(name, node());
  }

  /** The type this scope itself declares under a name. */
  ownType(name: string): TypeName | undefined {
    return this.types.get(name);
  }

  setType(name: string, id: NodeId): void {
    this.types.set(name, id);
  }

  /** Undefined when the file declares no type of the name. */
  lookupType(name: string): TypeName | undefined {
    return this.types.get(name) ?? this.parent?.lookupType(name);
  }
}

/** The nodes that declaring a name needs from the table. */
export interface Binder {
  emptyUnion(): NodeId;
  label(id: NodeId, name: string): void;
  /** The node of an import; UNKNOWN when a name in it is too long to keep. */
  imported(specifier: string, name: string, typeOnly: boolean): NodeId;
  /** The node of what constructing `of` gives. */
  result(of: NodeId): NodeId;
  /** A union that holds `held` and `added`: `held` itself when it is one. */
  join(held: NodeId, added: NodeId): NodeId;
}

/**
 * Declarations of one type name merge: an interface beside a class of the name, in either order, adds
 * to what the class gives. What is added later needs a union, so a lone class's node is wrapped.
 */
function mergeType(
  scope: Scope,
  name: string,
  first: () => NodeId,
  added: () => NodeId,
  binder: Binder,
): void {
  const held = scope.ownType(name);
  if (typeof held === "number") scope.setType(name, binder.join(held, added()));
  else scope.declareType(name, first);
}

export function declare(scope: Scope, name: string, binder: Binder): void {
  if (scope.has(name)) return;
  const id = binder.emptyUnion();
  binder.label(id, name);
  scope.bind(name, { id });
}

function bindImport(
  scope: Scope,
  local: string,
  from: NonNullable<Binding["imported"]>,
  binder: Binder,
): void {
  const id = binder.imported(from.specifier, from.name, from.typeOnly);
  if (id === UNKNOWN) declare(scope, local, binder);
  else {
    binder.label(id, local);
    scope.bind(local, { id, imported: from });
  }
}

function importDeclaration(node: t.ImportDeclaration, scope: Scope, binder: Binder): void {
  const specifier = node.source.value;
  const typeOnly = node.importKind === "type" || node.importKind === "typeof";
  // Imported for its effect alone: the specifier is kept.
  if (node.specifiers.length === 0) binder.imported(specifier, "*", typeOnly);
  for (const one of node.specifiers) {
    let name = one.type === "ImportDefaultSpecifier" ? "default" : "*";
    let only = typeOnly;
    if (one.type === "ImportSpecifier") {
      name = one.imported.type === "Identifier" ? one.imported.name : one.imported.value;
      only ||= one.importKind === "type" || one.importKind === "typeof";
    }
    bindImport(scope, one.local.name, { specifier, name, typeOnly: only }, binder);
  }
}

/** The declaration a statement holds, through labels and `export`. */
function declarationOf(statement: t.Statement): t.Node | null | undefined {
  let node: t.Node = statement;
  while (node.type === "LabeledStatement") node = node.body;
  if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
    return node.declaration;
  }
  return node;
}

/** Binds what the statements of one block declare, before any of them is walked. */
export function declareBlock(
  statements: readonly t.Statement[],
  scope: Scope,
  binder: Binder,
): void {
  for (const statement of statements) {
    const node = declarationOf(statement);
    switch (node?.type) {
      case "ImportDeclaration":
        importDeclaration(node, scope, binder);
        break;
      case "TSImportEqualsDeclaration": {
        const reference = node.moduleReference;
        const local = node.id.name;
        if (reference.type !== "TSExternalModuleReference") declare(scope, local, binder);
        else {
          const specifier = reference.expression.value;
          const typeOnly = node.importKind === "type";
          bindImport(scope, local, { specifier, name: "*", typeOnly }, binder);
        }
        break;
      }
      case "VariableDeclaration":
        if (node.kind === "var") break;
        for (const { id } of node.declarations) {
          for (const name of patternNames(id)) {
            declare(scope, name, binder);
            const binding = scope.lookup(name);
            if (node.declare === true && binding) binding.ambient = true;
          }
        }
        break;
      case "FunctionDeclaration":
        if (node.id) declare(scope, node.id.name, binder);
        break;
      case "ClassDeclaration":
      case "TSEnumDeclaration":
        if (node.id) {
          const { name } = node.id;
          declare(scope, name, binder);
          const value = scope.lookup(name)?.id ?? UNKNOWN;
          const isClass = node.type === "ClassDeclaration";
          const type = (): NodeId => (isClass ? binder.result(value) : UNKNOWN);
          mergeType(scope, name, type, type, binder);
        }
        break;
      case "TSModuleDeclaration":
        if (node.declare !== true) {
          let id: t.Node = node.id;
          while (id.type === "TSQualifiedName") id = id.left;
          if (id.type === "Identifier") declare(scope, id.name, binder);
        }
        break;
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration":
        mergeType(
          scope,
          node.id.name,
          () => binder.emptyUnion(),
          () => UNKNOWN,
          binder,
        );
        break;
      default:
    }
  }
}

/** The name an identifier or string stands for; null when it is too long to keep. */
export function keptName(name: string): string | null {
  return name.length > MAX_TEXT_LENGTH ? null : name;
}

/** The names a binding pattern declares. */
export function patternNames(pattern: t.Node): string[] {
  const names: string[] = [];
  const pending: t.Node[] = [pattern];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "Identifier") names.push(node.name);
    else if (node.type === "AssignmentPattern") pending.push(node.left);
    else if (node.type === "RestElement") pending.push(node.argument);
    else if (node.type === "ArrayPattern") {
      for (const element of node.elements) if (element) pending.push(element);
    } else if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        pending.push(property.type === "RestElement" ? property : property.value);
      }
    }
  }
  return names.reverse();
}

/** The statements a statement holds in which a `var` still belongs to the same function. */
function nested(node: t.Statement): (t.Node | null | undefined)[] {
  switch (node.type) {
    case "BlockStatement":
      return node.body;
    case "IfStatement":
      return [node.consequent, node.alternate];
    case "ForStatement":
      return [node.init, node.body];
    case "ForInStatement":
    case "ForOfStatement":
      return [node.left, node.body];
    case "WhileStatement":
    case "DoWhileStatement":
    case "LabeledStatement":
    case "WithStatement":
      return [node.body];
    case "SwitchStatement":
      return node.cases.flatMap((one) => one.consequent);
    case "TryStatement":
      return [node.block, node.handler?.body, node.finalizer];
    case "ExportNamedDeclaration":
      return [node.declaration];
    default:
      return [];
  }
}

/** The names that `var` declares anywhere in a function's statements, found without recursion. */
export function hoistedNames(statements: readonly t.Statement[]): string[] {
  const names: string[] = [];
  const pending: (t.Node | null | undefined)[] = [...statements];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    if (node.type !== "VariableDeclaration") {
      for (const child of nested(node as t.Statement)) pending.push(child);
    } else if (node.kind === "var" && node.declare !== true) {
      for (const { id } of node.declarations) {
        for (const name of patternNames(id)) names.push(name);
      }
    }
  }
  return names;
}
