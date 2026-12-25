// What a type denotes, as nodes of the same table as values: a name of another file stays a name,
// `typeof x` is the value itself, and a declared shape is an object or function whose parts are
// types. Whoever follows a `type` edge knows that everything behind it was declared, not seen.
import type * as t from "@babel/types";
import { UNKNOWN, type Member, type NodeId } from "./facts.ts";
import { keptName, type Scope } from "./scopes.ts";
import { literalText, propertyName } from "./syntax.ts";
import type { Table } from "./table.ts";

/** Generic types of the language that stand for their argument here. */
const WRAPPERS = new Set(["Promise", "Awaited", "NonNullable", "Readonly", "Partial", "Required"]);

type Signature = t.TSFunctionType | t.TSMethodSignature;

/** A type parameter hides whatever else has its name. */
export function declareTypeParameters(scope: Scope, parameters: unknown): void {
  const declaration = parameters as t.Node | null | undefined;
  if (declaration?.type !== "TSTypeParameterDeclaration") return;
  for (const { name } of declaration.params) scope.declareType(name.name, () => UNKNOWN);
}

function entityNames(node: t.Node): string[] {
  const names: string[] = [];
  let current = node;
  for (;;) {
    if (current.type === "TSQualifiedName") {
      names.push(current.right.name);
      current = current.left;
    } else if (current.type === "MemberExpression" && current.property.type === "Identifier") {
      names.push(current.property.name);
      current = current.object;
    } else break;
  }
  names.push(current.type === "Identifier" ? current.name : "");
  return names.reverse();
}

/** A type written as a name, with its first type argument. */
function namedType(
  table: Table,
  scope: Scope,
  names: readonly string[],
  argument: t.TSType | undefined,
): NodeId {
  const [first = "", second, third] = names;
  const found = scope.lookupType(first);
  if (found === undefined) {
    if (second !== undefined || !argument) return UNKNOWN;
    if (WRAPPERS.has(first)) return typeNode(table, scope, argument);
    return first === "ReturnType" ? table.result(typeNode(table, scope, argument)) : UNKNOWN;
  }
  if (third !== undefined) return UNKNOWN;
  if (typeof found === "number") return second === undefined ? found : UNKNOWN;
  if (second === undefined) {
    return found.name === "*" ? UNKNOWN : table.instance(found.specifier, found.name);
  }
  return found.name === "*" ? table.instance(found.specifier, second) : UNKNOWN;
}

/** `typeof x`, `typeof x.y` and `typeof import("m")`: the value itself. */
function queriedValue(table: Table, scope: Scope, query: t.TSTypeQuery): NodeId {
  const { exprName } = query;
  let value: NodeId;
  let names: string[];
  if (exprName.type === "TSImportType") {
    value = table.imported(exprName.source.value, "*", true);
    names = exprName.qualifier ? entityNames(exprName.qualifier) : [];
  } else {
    const [first = "", ...rest] = entityNames(exprName);
    value = first === "" ? UNKNOWN : (scope.lookup(first)?.id ?? table.global(first));
    names = rest;
  }
  for (const name of names) value = table.member(value, keptName(name));
  return value;
}

function allOf(table: Table, scope: Scope, types: readonly t.TSType[]): NodeId {
  const parts = types.map((one) => typeNode(table, scope, one));
  return table.union(parts.filter((part) => part !== UNKNOWN));
}

function annotated(table: Table, scope: Scope, annotation: t.Node | null | undefined): NodeId {
  return annotation?.type === "TSTypeAnnotation"
    ? typeNode(table, scope, annotation.typeAnnotation)
    : UNKNOWN;
}

/** A function type or method: parameters with their types, and what it returns. */
function signature(table: Table, scope: Scope, node: Signature): NodeId {
  const inner = scope.child();
  declareTypeParameters(inner, node.typeParameters);
  const parameters: NodeId[] = [];
  const returns: NodeId[] = [];
  const id = table.add({ kind: "function", parameters, returns });
  for (const param of node.params as t.Node[]) {
    if (param.type === "Identifier" && param.name === "this") continue;
    const type = annotated(table, inner, (param as t.Identifier).typeAnnotation);
    const rest = param.type === "RestElement" || type === UNKNOWN;
    table.link(parameters, rest ? UNKNOWN : table.add({ kind: "parameter", type }));
  }
  table.link(returns, annotated(table, inner, node.returnType));
  return id;
}

/** An interface or type literal, with what it extends spread into it. */
function objectType(
  table: Table,
  scope: Scope,
  elements: readonly t.TSTypeElement[],
  parents: readonly t.TSInterfaceHeritage[],
): NodeId {
  const properties: Member[] = [];
  const spreads: NodeId[] = [];
  const id = table.add({ kind: "object", properties, spreads });
  for (const parent of parents) {
    const argument = parent.typeArguments?.params[0];
    const spread = namedType(table, scope, entityNames(parent.expression), argument);
    if (spread !== UNKNOWN) table.link(spreads, spread);
  }
  for (const element of elements) {
    if (element.type !== "TSPropertySignature" && element.type !== "TSMethodSignature") continue;
    const name = propertyName(element.key, element.computed);
    if (name === null) continue;
    let value: NodeId;
    if (element.type === "TSPropertySignature") {
      value = annotated(table, scope, element.typeAnnotation);
    } else if (element.kind === "get") value = annotated(table, scope, element.returnType);
    else if (element.kind === "method") value = signature(table, scope, element);
    else continue;
    table.link(properties, { name, value });
  }
  return id;
}

/** The node of what a type denotes; UNKNOWN for what is not followed. */
export function typeNode(table: Table, scope: Scope, type: t.TSType): NodeId {
  table.enter();
  const node = denoted(table, scope, type);
  table.leave();
  return node;
}

function denoted(table: Table, scope: Scope, type: t.TSType): NodeId {
  switch (type.type) {
    case "TSParenthesizedType":
      return typeNode(table, scope, type.typeAnnotation);
    case "TSUnionType":
    case "TSIntersectionType":
      return allOf(table, scope, type.types);
    case "TSTypeQuery":
      return queriedValue(table, scope, type);
    case "TSImportType": {
      const names = type.qualifier ? entityNames(type.qualifier) : [];
      const [only] = names;
      return names.length === 1 && only !== undefined
        ? table.instance(type.source.value, only)
        : UNKNOWN;
    }
    case "TSTypeReference": {
      const argument = type.typeArguments?.params[0];
      return namedType(table, scope, entityNames(type.typeName), argument);
    }
    case "TSTypeLiteral":
      return objectType(table, scope, type.members, []);
    case "TSFunctionType":
      return signature(table, scope, type);
    case "TSIndexedAccessType": {
      const { indexType } = type;
      const key = indexType.type === "TSLiteralType" ? literalText(indexType.literal) : null;
      const object = typeNode(table, scope, type.objectType);
      return key === null || object === UNKNOWN ? UNKNOWN : table.member(object, keptName(key));
    }
    default:
      return UNKNOWN;
  }
}

/** What a `type` alias or an `interface` declares. */
export function declarationType(
  table: Table,
  scope: Scope,
  node: t.TSTypeAliasDeclaration | t.TSInterfaceDeclaration,
): NodeId {
  const inner = scope.child();
  declareTypeParameters(inner, node.typeParameters);
  return node.type === "TSTypeAliasDeclaration"
    ? typeNode(table, inner, node.typeAnnotation)
    : objectType(table, inner, node.body.body, node.extends ?? []);
}
