// Turns one syntax tree into the facts of facts.ts. The walk recurses once per level of the tree and
// stops at MAX_NESTING; what it does not model is walked for the calls in it and yields UNKNOWN.
import type * as t from "@babel/types";
import {
  MAX_DIRECTIVES,
  NO_PATTERNS,
  UNKNOWN,
  type DeclaredType,
  type Directive,
  type Export,
  type FileFacts,
  type ImportSite,
  type Literal,
  type LiteralPatterns,
  type Member,
  type NodeId,
  type TypeExport,
} from "./facts.ts";
import { valueMatches } from "../engine/match.ts";
import { isIdentifier } from "../engine/shown.ts";
import type { ValueSpec } from "../model/rule.ts";
import { environmentReads, STATIC_ENVIRONMENT, type Candidate } from "./environment.ts";
import { matchLiteral, patternText } from "./literals.ts";
import {
  declare,
  declareBlock,
  hoistedNames,
  keptName,
  patternNames,
  Scope,
  type Binding,
  type TypeName,
} from "./scopes.ts";
import {
  ASSERTIONS,
  directive,
  isNode,
  literalText,
  propertyName,
  TRANSPARENT,
  unwrapped,
} from "./syntax.ts";
import { LimitReached, Table, type NodeOf } from "./table.ts";
import { declarationType, declareTypeParameters, typeNode } from "./types.ts";

type FunctionNode = t.Function | t.ClassMethod | t.ClassPrivateMethod | t.ObjectMethod;
type ClassNode = t.ClassDeclaration | t.ClassExpression;

/** What `this` stands for: the members of one side of a class, or an object literal. */
type This =
  | { members: Map<string, NodeId>; superclass: NodeId | null }
  | { object: NodeId; superclass: null }
  | null;

/** Where the walk is. */
interface Context {
  scope: Scope;
  self: This;
  symbol: string | null;
  /** Of the enclosing function; null outside one. */
  returns: NodeId[] | null;
  /** The exports of the file or of the enclosing namespace. */
  exports: Export[];
  types: TypeExport[];
}

/** Members of a node that hold no code. */
const NOT_CODE = new Set([
  "loc",
  "extra",
  "comments",
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
  "implements",
]);
/** Declarations that make no value of their own, and may share a name with one that does. */
const NO_VALUE = new Set(["TSTypeAliasDeclaration", "TSInterfaceDeclaration", "TSDeclareFunction"]);
const LOGICAL_ASSIGNMENTS = new Set(["||=", "&&=", "??="]);

const isTypeKind = (kind: string | null | undefined): boolean =>
  kind === "type" || kind === "typeof";

/** The name a function or class without one is told by; none for text no identifier is written as. */
const toldBy = (name: string | null): string | undefined =>
  name !== null && isIdentifier(name) ? name : undefined;

/**
 * For each pattern, the first type it takes among those the file declares and exports itself, at its
 * top level. A re-export from another file declares nothing here.
 */
function declaredTypes(
  body: readonly t.Statement[],
  patterns: readonly ValueSpec[],
): DeclaredType[] {
  if (patterns.length === 0) return [];
  const declared = new Map<string, t.Node>();
  const exported: { name: string; local: string }[] = [];
  for (const statement of body) {
    const exports = statement.type === "ExportNamedDeclaration" ? statement : null;
    if (exports?.source) continue;
    const node = exports ? exports.declaration : statement;
    if (node?.type === "TSTypeAliasDeclaration" || node?.type === "TSInterfaceDeclaration") {
      const { name } = node.id;
      if (!declared.has(name)) declared.set(name, node);
      if (exports) exported.push({ name, local: name });
    }
    for (const specifier of exports?.specifiers ?? []) {
      if (specifier.type !== "ExportSpecifier") continue;
      const { exported: as, local } = specifier;
      const name = as.type === "Identifier" ? as.name : as.value;
      exported.push({ name, local: local.type === "Identifier" ? local.name : local.value });
    }
  }
  const types = exported.flatMap(({ name, local }): DeclaredType[] => {
    const start = declared.get(local)?.loc?.start;
    const kept = keptName(name);
    return start === undefined || kept === null ? [] : [{ name: kept, ...start }];
  });
  types.sort((a, b) => a.line - b.line || a.column - b.column);
  const found = patterns.flatMap(
    (spec) => types.find(({ name }) => valueMatches(spec, name)) ?? [],
  );
  found.sort((a, b) => a.line - b.line || a.column - b.column);
  return [...new Set(found)].map(({ name, line, column }) => ({ name, line, column }));
}

class Extraction extends Table {
  private readonly moduleExports: NodeId[] = [];
  private readonly stars: FileFacts["stars"] = [];
  private readonly imports: ImportSite[] = [];
  /** The literals that matched, by their node, so that one walked twice is one. */
  private readonly literals = new Map<t.Node, Literal>();
  private readonly reads = new Map<t.Node, Candidate>();
  private readonly ambients = new Map<Binding, NodeId>();
  private readonly requests: { literal: Literal; options: NodeId[] }[] = [];
  /** What `addHeaders` has found, so that options that many requests share are read once. */
  private readonly optionHeaders = new Map<NodeId, ReadonlySet<string>>();
  private readonly valueHeaders = new Map<NodeId, ReadonlySet<string>>();
  private readonly objectHeaders = new Map<NodeOf<"object">, ReadonlySet<string>>();
  private readonly headerProperties = new Map<NodeOf<"object">["properties"], NodeId[]>();

  private readonly patterns: LiteralPatterns;

  constructor(patterns: LiteralPatterns) {
    super();
    this.patterns = patterns;
  }

  run(program: t.Program): Omit<FileFacts, "directives"> {
    const exports: Export[] = [];
    const types: TypeExport[] = [];
    const scope = new Scope(null);
    const context: Context = { scope, self: null, symbol: null, returns: null, exports, types };
    this.block(program.body, context, true);
    const [first, ...rest] = this.moduleExports;
    const moduleExports =
      first === undefined ? null : rest.length === 0 ? first : this.union(this.moduleExports);
    const { nodes, stars, imports, longSpecifier } = this;
    const cutSpecifiers = [...this.cutSpecifiers];
    this.addHeaders();
    const literals = [...this.literals.values()];
    const environment = environmentReads([...this.reads.values()], (id) => this.reach(id));
    const declared = declaredTypes(program.body, this.patterns.types);
    const links = { nodes, exports, types, stars, imports, moduleExports };
    return { ...links, literals, environment, declared, longSpecifier, cutSpecifiers };
  }

  // Literals and environment names.

  private literal(node: t.Node, context: Context): void {
    const text = patternText(node);
    if (text === null) return;
    const found = matchLiteral(text, this.patterns);
    if (found === null) return;
    const { line = 1, column = 0 } = node.loc?.start ?? {};
    this.literals.set(node, { line, column, symbol: context.symbol, ...found, headers: [] });
  }

  /** The literal that is the address of a request: written there, or in `new URL` or `new Request`. */
  private address(node: t.Node, context: Context): Literal | undefined {
    const written = unwrapped(node);
    if (written.type !== "NewExpression") return this.literals.get(written);
    const {
      callee,
      arguments: [first],
    } = written;
    if (callee.type !== "Identifier" || !first) return undefined;
    const { name } = callee;
    if ((name !== "URL" && name !== "Request") || context.scope.lookup(name)) return undefined;
    return this.address(first, context);
  }

  /** The names of an object's properties under `key`, or of the object itself, through spreads. */
  private objects(id: NodeId): NodeOf<"object">[] {
    const found = new Set<NodeOf<"object">>();
    const open = [id];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      for (const node of this.reach(next)) {
        if (node.kind !== "object" || found.has(node)) continue;
        found.add(node);
        for (const spread of node.spreads) open.push(spread);
      }
    }
    return [...found];
  }

  /** The headers looked for that an object written as headers holds. */
  private heldBy(object: NodeOf<"object">): ReadonlySet<string> {
    let held = this.objectHeaders.get(object);
    if (held === undefined) {
      const names = new Set(object.properties.map(({ name }) => name?.toLowerCase()));
      held = new Set(this.patterns.headers.filter((header) => names.has(header)));
      this.objectHeaders.set(object, held);
    }
    return held;
  }

  /** The headers looked for in a value of `headers`: an object, or `new Headers` of one. */
  private headersIn(value: NodeId): ReadonlySet<string> {
    let held = this.valueHeaders.get(value);
    if (held === undefined) {
      const written = this.reach(value).flatMap((node) => {
        if (node.kind !== "call" || !node.new) return [];
        const made = this.reach(node.callee).some(
          (callee) => callee.kind === "global" && callee.name === "Headers",
        );
        const [first] = node.arguments;
        return made && first !== undefined ? this.objects(first) : [];
      });
      const objects = [...this.objects(value), ...written];
      held = new Set(objects.flatMap((object) => [...this.heldBy(object)]));
      this.valueHeaders.set(value, held);
    }
    return held;
  }

  /** The headers looked for in the options of a request. */
  private headersOf(option: NodeId): ReadonlySet<string> {
    let held = this.optionHeaders.get(option);
    if (held === undefined) {
      const values = new Set<NodeId>();
      for (const { properties } of this.objects(option)) {
        for (const value of this.headerValues(properties)) values.add(value);
      }
      held = new Set([...values].flatMap((value) => [...this.headersIn(value)]));
      this.optionHeaders.set(option, held);
    }
    return held;
  }

  /** The values of the `headers` properties; each list of properties is looked through once. */
  private headerValues(properties: NodeOf<"object">["properties"]): readonly NodeId[] {
    let values = this.headerProperties.get(properties);
    if (values === undefined) {
      values = properties.flatMap(({ name, value }) => (name === "headers" ? [value] : []));
      this.headerProperties.set(properties, values);
    }
    return values;
  }

  private addHeaders(): void {
    for (const { literal, options } of this.requests) {
      for (const option of options) {
        for (const header of this.headersOf(option)) {
          if (!literal.headers.includes(header)) literal.headers.push(header);
        }
      }
    }
  }

  private candidate(
    node: t.Node,
    from: Candidate["from"],
    variable: string | null,
    context: Context,
  ): void {
    if (variable === null) return;
    const { line = 1, column = 0 } = node.loc?.start ?? {};
    this.reads.set(node, { from, variable, line, column, symbol: context.symbol });
  }

  private importSite(node: t.Node, written: string, typeOnly: boolean): void {
    const specifier = this.specifier(written);
    if (specifier === null) return;
    const { line = 1, column = 0 } = node.loc?.start ?? {};
    this.link(this.imports, { specifier, typeOnly, line, column });
  }

  private annotation(node: t.Node, context: Context): NodeId {
    const annotated = (node as { typeAnnotation?: t.Node | null }).typeAnnotation;
    if (annotated?.type !== "TSTypeAnnotation") return UNKNOWN;
    return typeNode(this, context.scope, annotated.typeAnnotation);
  }

  /** `value` with the type that `type` denotes, without changing a node that others refer to. */
  private typed(value: NodeId, type: NodeId): NodeId {
    return type === UNKNOWN ? value : this.add({ kind: "union", values: [value], type });
  }

  /** Fills the node that was made for a type when its block was declared. */
  private declaredType(
    node: t.TSTypeAliasDeclaration | t.TSInterfaceDeclaration,
    context: Context,
  ): void {
    const declared = context.scope.lookupType(node.id.name);
    // A lone body, such as that of an `if`, declares nothing ahead: an outer class or enum takes no more.
    if (typeof declared === "number" && this.node(declared).kind === "union") {
      this.push(declared, declarationType(this, context.scope, node));
    }
  }

  private exportType(context: Context, name: string, type: TypeName | undefined): void {
    const kept = keptName(name);
    let value: NodeId = UNKNOWN;
    if (typeof type === "number") value = type;
    else if (type && type.name !== "*") value = this.instance(type.specifier, type.name);
    if (kept !== null && value !== UNKNOWN) this.link(context.types, { name: kept, value });
  }

  // Names.

  private named(name: string | null): NodeId {
    const id = this.emptyUnion();
    if (name !== null) this.label(id, name);
    return id;
  }

  /** The node a reference to `name` has. */
  private reference(name: string, context: Context): NodeId {
    const binding = context.scope.lookup(name);
    if (!binding) return this.global(name);
    if (binding.imported?.typeOnly === true) return UNKNOWN;
    return binding.ambient === true ? this.ambient(binding, name) : binding.id;
  }

  /**
   * `declare` makes no value: what reads such a name reads what the name stands for without the
   * declaration, beside the declared type.
   */
  private ambient(binding: Binding, name: string): NodeId {
    let id = this.ambients.get(binding);
    if (id === undefined) {
      id = this.union([binding.id, this.global(name)]);
      this.label(id, name);
      this.ambients.set(binding, id);
    }
    return id;
  }

  private assignName(name: string, value: NodeId, context: Context): void {
    const binding = context.scope.lookup(name);
    if (binding && !binding.imported) this.push(binding.id, value);
  }

  private block(statements: readonly t.Statement[], context: Context, hoists = false): void {
    if (hoists) {
      for (const name of hoistedNames(statements)) declare(context.scope, name, this);
    }
    declareBlock(statements, context.scope, this);
    for (const statement of statements) this.visit(statement, context);
  }

  private inner(context: Context): Context {
    return { ...context, scope: new Scope(context.scope) };
  }

  // The walk.

  /** The value of an expression; `assigned` names a function or class that has no name. */
  private visit(node: t.Node, context: Context, assigned?: string): NodeId {
    this.enter();
    const value = this.dispatch(node, context, assigned);
    this.leave();
    return value;
  }

  private children(node: t.Node, context: Context): NodeId {
    for (const [key, value] of Object.entries(node)) {
      if (NOT_CODE.has(key)) continue;
      for (const child of Array.isArray(value) ? (value as unknown[]) : [value]) {
        if (isNode(child)) this.visit(child, context);
      }
    }
    return UNKNOWN;
  }

  private dispatch(node: t.Node, context: Context, assigned?: string): NodeId {
    if (TRANSPARENT.has(node.type)) {
      return this.visit((node as t.TSNonNullExpression).expression, context, assigned);
    }
    if (ASSERTIONS.has(node.type)) {
      const { expression, typeAnnotation } = node as t.TSAsExpression;
      const value = this.visit(expression, context, assigned);
      return this.typed(value, typeNode(this, context.scope, typeAnnotation));
    }
    switch (node.type) {
      case "AwaitExpression": {
        const value = this.visit(node.argument, context, assigned);
        const settled = this.node(value);
        if (settled.kind === "call") settled.awaited = true;
        return value;
      }
      case "Identifier":
        return this.reference(node.name, context);
      case "StringLiteral":
        this.literal(node, context);
        return this.string(node.value);
      case "TemplateLiteral": {
        this.literal(node, context);
        const text = literalText(node);
        return text === null ? this.children(node, context) : this.string(text);
      }
      case "MetaProperty":
        return node.meta.name === "import" ? this.global("import.meta") : UNKNOWN;
      case "MemberExpression":
      case "OptionalMemberExpression":
        return this.memberExpression(node, context);
      case "CallExpression":
      case "OptionalCallExpression":
      case "NewExpression":
        return this.call(node, context);
      case "ImportExpression": {
        const specifier = literalText(node.source);
        if (specifier === null) return this.children(node, context);
        if (node.options) this.visit(node.options, context);
        this.importSite(node, specifier, false);
        return this.imported(specifier, "*", false);
      }
      case "ConditionalExpression":
        this.visit(node.test, context);
        return this.union([
          this.visit(node.consequent, context),
          this.visit(node.alternate, context),
        ]);
      case "LogicalExpression":
        return this.union([this.visit(node.left, context), this.visit(node.right, context)]);
      case "SequenceExpression": {
        let value = UNKNOWN;
        for (const expression of node.expressions) value = this.visit(expression, context);
        return value;
      }
      case "AssignmentExpression":
        return this.assignment(node, context);
      case "UpdateExpression":
        if (node.argument.type !== "Identifier") return this.children(node, context);
        this.assignName(node.argument.name, UNKNOWN, context);
        return UNKNOWN;
      case "ObjectExpression":
        return this.object(node, context);
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return this.function(node, context, assigned);
      case "ClassExpression":
        return this.class(node, context, assigned);
      case "FunctionDeclaration": {
        const value = this.function(node, context);
        if (node.id) this.assignName(node.id.name, value, context);
        return value;
      }
      case "ClassDeclaration": {
        const value = this.class(node, context);
        if (node.id) this.assignName(node.id.name, value, context);
        return value;
      }
      case "VariableDeclaration":
        for (const declarator of node.declarations) this.declarator(declarator, context);
        return UNKNOWN;
      case "ReturnStatement":
        if (node.argument) {
          const value = this.visit(node.argument, context);
          if (context.returns) this.link(context.returns, value);
        }
        return UNKNOWN;
      case "BlockStatement":
        this.block(node.body, this.inner(context));
        return UNKNOWN;
      case "StaticBlock":
        this.block(node.body, { ...this.inner(context), returns: null }, true);
        return UNKNOWN;
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
        return this.loop(node, context);
      case "SwitchStatement": {
        this.visit(node.discriminant, context);
        const inner = this.inner(context);
        const body = node.cases.flatMap((one) => one.consequent);
        declareBlock(body, inner.scope, this);
        for (const one of node.cases) if (one.test) this.visit(one.test, inner);
        for (const statement of body) this.visit(statement, inner);
        return UNKNOWN;
      }
      case "CatchClause": {
        const inner = this.inner(context);
        if (node.param) {
          for (const name of patternNames(node.param)) declare(inner.scope, name, this);
          this.bind(node.param, UNKNOWN, inner);
        }
        this.visit(node.body, inner);
        return UNKNOWN;
      }
      case "ImportDeclaration": {
        const typeOnly =
          isTypeKind(node.importKind) ||
          (node.specifiers.length > 0 &&
            node.specifiers.every(
              (one) => one.type === "ImportSpecifier" && isTypeKind(one.importKind),
            ));
        this.importSite(node, node.source.value, typeOnly);
        if (!typeOnly && node.source.value.startsWith(STATIC_ENVIRONMENT)) {
          for (const one of node.specifiers) {
            if (one.type !== "ImportSpecifier" || isTypeKind(one.importKind)) continue;
            this.candidate(one, "import", propertyName(one.imported, false), context);
          }
        }
        return UNKNOWN;
      }
      case "TSDeclareFunction":
        return UNKNOWN;
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration":
        this.declaredType(node, context);
        return UNKNOWN;
      case "ExportNamedDeclaration":
        this.exportNamed(node, context);
        return UNKNOWN;
      case "ExportDefaultDeclaration":
        this.exportDefault(node, context);
        return UNKNOWN;
      case "ExportAllDeclaration": {
        const specifier = this.specifier(node.source.value);
        const typeOnly = node.exportKind === "type";
        if (specifier !== null) this.link(this.stars, { specifier, typeOnly });
        this.importSite(node, node.source.value, typeOnly);
        return UNKNOWN;
      }
      case "TSExportAssignment":
        this.link(this.moduleExports, this.visit(node.expression, context));
        return UNKNOWN;
      case "TSImportEqualsDeclaration": {
        const { moduleReference } = node;
        if (moduleReference.type === "TSExternalModuleReference") {
          const typeOnly = node.importKind === "type";
          this.importSite(node, moduleReference.expression.value, typeOnly);
        }
        let entity: t.Node = node.moduleReference;
        const names: (string | null)[] = [];
        while (entity.type === "TSQualifiedName") {
          names.push(keptName(entity.right.name));
          entity = entity.left;
        }
        if (entity.type === "Identifier") {
          let value = this.reference(entity.name, context);
          for (const name of names.reverse()) value = this.member(value, name);
          this.assignName(node.id.name, value, context);
        }
        return UNKNOWN;
      }
      case "TSModuleDeclaration":
        this.namespace(node, context);
        return UNKNOWN;
      case "TSEnumDeclaration":
        for (const { initializer } of node.body.members) {
          if (initializer) this.visit(initializer, context);
        }
        this.assignName(node.id.name, UNKNOWN, context);
        return UNKNOWN;
      default:
        // A type holds no value and no call.
        return node.type.startsWith("TS") ? UNKNOWN : this.children(node, context);
    }
  }

  private memberExpression(
    node: t.MemberExpression | t.OptionalMemberExpression,
    context: Context,
  ): NodeId {
    const name = propertyName(node.property, node.computed);
    if (node.computed) this.visit(node.property, context);
    const object = unwrapped(node.object);
    if (object.type === "ThisExpression") return this.ofThis(name, context);
    if (object.type === "Super" || this.isCommonJs(node, context)) return UNKNOWN;
    const value = this.visit(node.object, context);
    this.candidate(node, { member: value }, name, context);
    return this.member(value, name);
  }

  private ofThis(name: string | null, context: Context): NodeId {
    const { self } = context;
    if (!self || name === null) return UNKNOWN;
    if ("object" in self) return this.member(self.object, name);
    let id = self.members.get(name);
    if (id === undefined) self.members.set(name, (id = this.named(name)));
    return id;
  }

  /** `exports` or `module.exports`, when the file binds neither name itself. */
  private isCommonJs(node: t.Node, context: Context): boolean {
    if (node.type === "Identifier") {
      return node.name === "exports" && !context.scope.lookup("exports");
    }
    if (node.type !== "MemberExpression") return false;
    return (
      node.object.type === "Identifier" &&
      node.object.name === "module" &&
      !context.scope.lookup("module") &&
      propertyName(node.property, node.computed) === "exports"
    );
  }

  private call(
    node: t.CallExpression | t.OptionalCallExpression | t.NewExpression,
    context: Context,
  ): NodeId {
    let isNew = node.type === "NewExpression";
    let callee: NodeId;
    const [first] = node.arguments;
    if (
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      !context.scope.lookup("require") &&
      first
    ) {
      const specifier = literalText(first);
      if (specifier !== null) {
        this.importSite(node, specifier, false);
        return this.imported(specifier, "*", false);
      }
    }
    if (node.callee.type === "Super") {
      callee = context.self?.superclass ?? UNKNOWN;
      isNew = true;
    } else {
      callee =
        node.callee.type === "V8IntrinsicIdentifier" ? UNKNOWN : this.visit(node.callee, context);
    }
    const args: NodeId[] = [];
    for (const argument of node.arguments) {
      const value = this.visit(argument, context);
      this.link(args, argument.type === "SpreadElement" ? UNKNOWN : value);
    }
    const literal = first && this.address(first, context);
    if (literal) this.requests.push({ literal, options: args.slice(1) });
    const variable = first && literalText(first);
    if (typeof variable === "string") {
      this.candidate(node, { get: callee }, keptName(variable), context);
    }
    const start = node.loc?.start;
    return this.add({
      kind: "call",
      callee,
      arguments: args,
      new: isNew,
      line: start?.line ?? 1,
      column: start?.column ?? 0,
      symbol: context.symbol,
    });
  }

  private assignment(node: t.AssignmentExpression, context: Context): NodeId {
    const left = unwrapped(node.left);
    let assigned: string | undefined;
    if (left.type === "Identifier") assigned = left.name;
    else if (left.type === "MemberExpression") {
      assigned = toldBy(propertyName(left.property, left.computed));
    }
    const value = this.visit(node.right, context, assigned);
    if (node.operator === "=") {
      this.bind(left, value, context);
      return value;
    }
    if (LOGICAL_ASSIGNMENTS.has(node.operator)) {
      const before = this.visit(left, context);
      // Reading a member has walked it; walking it again would record its calls twice.
      if (left.type === "MemberExpression") this.assignMember(left, value, context, true);
      else this.bind(left, value, context);
      return this.union([before, value]);
    }
    this.bind(left, UNKNOWN, context);
    return UNKNOWN;
  }

  /** Gives the names and targets of a pattern what they take of `source`; null gives nothing. */
  private bind(pattern: t.Node, source: NodeId | null, context: Context): void {
    this.enter();
    const type = this.annotation(pattern, context);
    switch (pattern.type) {
      case "Identifier": {
        const binding = context.scope.lookup(pattern.name);
        if (!binding || binding.imported) break;
        if (type !== UNKNOWN) this.node(binding.id).type = type;
        if (source !== null) this.push(binding.id, source);
        break;
      }
      case "AssignmentPattern": {
        const fallback = this.visit(pattern.right, context);
        const left = this.annotation(pattern.left, context);
        const value = source === null ? fallback : this.union([source, fallback]);
        // An identifier takes its own annotation; a pattern's is on what it takes apart.
        this.bind(pattern.left, left === UNKNOWN ? this.typed(value, type) : value, context);
        break;
      }
      case "ObjectPattern": {
        const whole = this.typed(source ?? UNKNOWN, type);
        for (const property of pattern.properties) {
          if (property.type === "RestElement") {
            const rest = this.add({ kind: "object", properties: [], spreads: [whole] });
            this.bind(property.argument, rest, context);
          } else {
            if (property.computed) this.visit(property.key, context);
            const name = propertyName(property.key, property.computed);
            this.candidate(property, { member: whole }, name, context);
            this.bind(property.value, this.member(whole, name), context);
          }
        }
        break;
      }
      case "ArrayPattern":
        for (const element of pattern.elements) {
          if (element) this.bind(element, UNKNOWN, context);
        }
        break;
      case "RestElement":
        this.bind(pattern.argument, UNKNOWN, context);
        break;
      case "MemberExpression":
        this.assignMember(pattern, source ?? UNKNOWN, context);
        break;
      default: {
        const target = unwrapped(pattern);
        if (target !== pattern) this.bind(target, source, context);
      }
    }
    this.leave();
  }

  /** `walked` says that the target's own expressions have been visited already. */
  private assignMember(
    node: t.MemberExpression,
    value: NodeId,
    context: Context,
    walked = false,
  ): void {
    const name = propertyName(node.property, node.computed);
    if (node.computed && !walked) this.visit(node.property, context);
    const object = unwrapped(node.object);
    if (this.isCommonJs(node, context)) {
      this.link(this.moduleExports, value);
    } else if (this.isCommonJs(object, context)) {
      if (name !== null) this.link(context.exports, { name, value, typeOnly: false });
    } else if (object.type === "ThisExpression") {
      const member = this.ofThis(name, context);
      // The members of an object literal are its properties, which later writes do not change.
      if (context.self && "members" in context.self && name !== null) this.push(member, value);
    } else if (!walked) {
      this.visit(node.object, context);
    }
  }

  private declarator(node: t.VariableDeclarator, context: Context): void {
    const name = node.id.type === "Identifier" ? node.id.name : undefined;
    // At module level, what runs while a variable is declared is told by the variable's name.
    const symbol = context.symbol ?? (context.returns ? null : keptName(name ?? "") || null);
    const value = node.init ? this.visit(node.init, { ...context, symbol }, name) : null;
    this.bind(node.id, value, context);
  }

  private loop(
    node: t.ForStatement | t.ForInStatement | t.ForOfStatement,
    context: Context,
  ): NodeId {
    const inner = this.inner(context);
    const head = node.type === "ForStatement" ? node.init : node.left;
    if (head?.type === "VariableDeclaration" && head.kind !== "var") {
      for (const { id } of head.declarations) {
        for (const name of patternNames(id)) declare(inner.scope, name, this);
      }
    }
    if (node.type === "ForStatement") return this.children(node, inner);
    this.visit(node.right, inner);
    if (node.left.type === "VariableDeclaration") {
      for (const { id } of node.left.declarations) this.bind(id, UNKNOWN, inner);
    } else {
      this.bind(node.left, UNKNOWN, inner);
    }
    this.visit(node.body, inner);
    return UNKNOWN;
  }

  private decorators(node: object, context: Context): void {
    const { decorators } = node as { decorators?: t.Decorator[] | null };
    for (const decorator of decorators ?? []) this.visit(decorator.expression, context);
  }

  private function(node: FunctionNode, context: Context, assigned?: string): NodeId {
    const own = "id" in node && node.id ? node.id.name : undefined;
    const parameters: NodeId[] = [];
    const returns: NodeId[] = [];
    const id = this.add({ kind: "function", parameters, returns });
    const method = node.type.endsWith("Method");
    const name = method ? assigned : (own ?? assigned);
    const inner: Context = {
      scope: new Scope(context.scope),
      // Only an arrow function and a method keep what `this` stood for where they are written.
      self: node.type === "ArrowFunctionExpression" || method ? context.self : null,
      symbol: keptName(name ?? "") || context.symbol,
      returns,
      exports: context.exports,
      types: context.types,
    };
    if (node.type === "FunctionExpression" && own !== undefined) {
      inner.scope.bind(own, { id });
    }
    declareTypeParameters(inner.scope, node.typeParameters);
    const params = (node.params as t.Node[]).map((param) => {
      this.decorators(param, context);
      return param.type === "TSParameterProperty" ? param.parameter : param;
    });
    for (const param of params) {
      for (const bound of patternNames(param)) declare(inner.scope, bound, this);
    }
    for (const param of params) this.parameter(param, parameters, inner);
    if (node.body.type !== "BlockStatement") {
      this.link(returns, this.visit(node.body, inner));
    } else {
      this.block(node.body.body, inner, true);
    }
    if (node.generator === true) returns.splice(0, returns.length, UNKNOWN);
    const declared = node.returnType;
    if (declared?.type === "TSTypeAnnotation") {
      const type = typeNode(this, inner.scope, declared.typeAnnotation);
      if (type !== UNKNOWN) this.link(returns, this.add({ kind: "unknown", type }));
    }
    return id;
  }

  private parameter(param: t.Node, parameters: NodeId[], context: Context): void {
    if (param.type === "Identifier" && param.name === "this") return;
    if (param.type === "RestElement") {
      this.link(parameters, UNKNOWN);
      this.bind(param, UNKNOWN, context);
      return;
    }
    const target = param.type === "AssignmentPattern" ? param.left : param;
    const type = this.annotation(target, context);
    const id = this.add({ kind: "parameter", ...(type !== UNKNOWN && { type }) });
    this.link(parameters, id);
    let value = id;
    if (param.type === "AssignmentPattern") {
      value = this.union([id, this.visit(param.right, context)]);
    }
    if (target.type === "Identifier") this.assignName(target.name, value, context);
    else if (target.type === "ObjectPattern") {
      // The annotation is already on the parameter's node.
      this.bind({ ...target, typeAnnotation: null }, value, context);
    } else this.bind(target, value, context);
  }

  private object(node: t.ObjectExpression, context: Context): NodeId {
    const properties: Member[] = [];
    const spreads: NodeId[] = [];
    const id = this.add({ kind: "object", properties, spreads });
    const own: Context = { ...context, self: { object: id, superclass: null } };
    for (const property of node.properties) {
      if (property.type === "SpreadElement") {
        this.link(spreads, this.visit(property.argument, context));
        continue;
      }
      if (property.computed) this.visit(property.key, context);
      const name = propertyName(property.key, property.computed);
      let value: NodeId;
      if (property.type === "ObjectProperty") {
        value = this.visit(property.value, context, toldBy(name));
      } else {
        const method = this.function(property, own, toldBy(name));
        if (property.kind === "set") continue;
        value =
          property.kind === "get" ? this.union(this.node<"function">(method).returns) : method;
      }
      this.link(properties, { name, value });
    }
    return id;
  }

  private class(node: ClassNode, context: Context, assigned?: string): NodeId {
    const own = node.id?.name ?? assigned;
    const superclass = node.superClass ? this.visit(node.superClass, context) : null;
    const shape: NodeOf<"class"> = {
      kind: "class",
      instance: [],
      static: [],
      constructorFunction: null,
      superclass,
    };
    const id = this.add(shape);
    this.decorators(node, context);
    const scope = new Scope(context.scope);
    if (node.id) {
      scope.bind(node.id.name, { id });
      scope.declareType(node.id.name, () => this.result(id));
    }
    declareTypeParameters(scope, node.typeParameters);
    const sides = {
      instance: new Map<string, NodeId>(),
      static: new Map<string, NodeId>(),
    };
    const computed: { side: keyof typeof sides; value: NodeId }[] = [];
    const inClass = (side: keyof typeof sides): Context => ({
      ...context,
      scope,
      self: { members: sides[side], superclass },
      returns: null,
    });
    for (const member of node.body.body) {
      if (member.type === "StaticBlock") {
        this.visit(member, inClass("static"));
        continue;
      }
      if (!("key" in member)) continue;
      const side = member.static ? "static" : "instance";
      const here = inClass(side);
      this.decorators(member, here);
      const isComputed = "computed" in member && member.computed;
      if (isComputed) this.visit(member.key, { ...context, scope });
      const name = propertyName(member.key, isComputed);
      const label = toldBy(name);
      const qualified =
        label === undefined ? null : own === undefined ? label : keptName(`${own}.${label}`);
      const slot = (): NodeId => {
        const found = name === null ? undefined : sides[side].get(name);
        if (found !== undefined) return found;
        const made = this.named(name);
        if (name === null) this.link(computed, { side, value: made });
        else sides[side].set(name, made);
        return made;
      };
      switch (member.type) {
        case "ClassProperty":
        case "ClassPrivateProperty":
        case "ClassAccessorProperty": {
          const target = slot();
          const type = this.annotation(member, here);
          if (type !== UNKNOWN) this.node(target).type = type;
          if (!member.value) break;
          const symbol = qualified ?? here.symbol;
          // A function in a field is told by the class and the field, as a method is.
          const value = this.visit(member.value, { ...here, symbol, returns: [] });
          this.push(target, value);
          break;
        }
        case "ClassMethod":
        case "ClassPrivateMethod": {
          if (member.kind === "constructor") {
            const method = this.function(member, here, qualified ?? undefined);
            shape.constructorFunction = method;
            this.parameterProperties(member, method, sides.instance);
            break;
          }
          const method = this.function(member, here, qualified ?? undefined);
          const target = slot();
          if (member.kind === "method") this.push(target, method);
          else if (member.kind === "get") {
            for (const value of this.node<"function">(method).returns) this.push(target, value);
          }
          break;
        }
        default:
      }
    }
    for (const side of ["instance", "static"] as const) {
      for (const [name, value] of sides[side]) this.link(shape[side], { name, value });
    }
    for (const { side, value } of computed) this.link(shape[side], { name: null, value });
    return id;
  }

  /** `constructor(private x: T)` declares a member that holds the parameter. */
  private parameterProperties(
    node: t.ClassMethod | t.ClassPrivateMethod,
    constructorFunction: NodeId,
    members: Map<string, NodeId>,
  ): void {
    const { parameters } = this.node<"function">(constructorFunction);
    let index = 0;
    for (const param of node.params as t.Node[]) {
      if (param.type === "Identifier" && param.name === "this") continue;
      const value = parameters[index++] ?? UNKNOWN;
      if (param.type !== "TSParameterProperty") continue;
      const [name] = patternNames(param.parameter);
      const kept = keptName(name ?? "");
      if (!kept) continue;
      let member = members.get(kept);
      if (member === undefined) members.set(kept, (member = this.named(kept)));
      this.push(member, value);
    }
  }

  private namespace(node: t.TSModuleDeclaration, context: Context): void {
    // An ambient module or `declare global` creates no value.
    if (node.declare === true || !node.body) return;
    const names: string[] = [];
    let id: t.Node = node.id;
    while (id.type === "TSQualifiedName") {
      names.push(id.right.name);
      id = id.left;
    }
    if (id.type !== "Identifier") return;
    const exports: Export[] = [];
    // A type of a namespace is named through it, which is not followed.
    const inner: Context = {
      ...this.inner(context),
      self: null,
      returns: null,
      exports,
      types: [],
    };
    this.block(node.body.body, inner, true);
    const properties: Member[] = [];
    for (const { name, value } of exports) this.link(properties, { name, value });
    let value = this.add({ kind: "object", properties, spreads: [] });
    for (const name of names) {
      const member = { name: keptName(name), value };
      value = this.add({ kind: "object", properties: [member], spreads: [] });
    }
    this.assignName(id.name, value, context);
  }

  // Exports.

  private export(context: Context, name: string, value: NodeId, typeOnly = false): void {
    const kept = keptName(name);
    if (kept !== null) this.link(context.exports, { name: kept, value, typeOnly });
  }

  private exportNamed(node: t.ExportNamedDeclaration, context: Context): void {
    const typeOnly = node.exportKind === "type";
    const { declaration, source } = node;
    if (source) {
      const onlyTypes =
        node.specifiers.length > 0 &&
        node.specifiers.every((one) => one.type === "ExportSpecifier" && one.exportKind === "type");
      this.importSite(node, source.value, typeOnly || onlyTypes);
    }
    if (declaration && !NO_VALUE.has(declaration.type)) {
      this.visit(declaration, context);
      let names: string[] = [];
      if (declaration.type === "VariableDeclaration") {
        names = declaration.declarations.flatMap(({ id }) => patternNames(id));
      } else if ("id" in declaration && declaration.id) {
        // `namespace N.M` declares `N`.
        let id: t.Node = declaration.id;
        while (id.type === "TSQualifiedName") id = id.left;
        if (id.type === "Identifier") names = [id.name];
      }
      for (const name of names) {
        const binding: Binding | undefined = context.scope.lookup(name);
        if (binding) this.export(context, name, binding.id, binding.imported?.typeOnly);
        if (declaration.type === "ClassDeclaration") {
          this.exportType(context, name, context.scope.lookupType(name));
        }
      }
    } else if (
      declaration?.type === "TSTypeAliasDeclaration" ||
      declaration?.type === "TSInterfaceDeclaration"
    ) {
      this.declaredType(declaration, context);
      const { name } = declaration.id;
      this.exportType(context, name, context.scope.lookupType(name));
    }
    for (const specifier of node.specifiers) {
      const { exported } = specifier;
      const name = exported.type === "Identifier" ? exported.name : exported.value;
      if (specifier.type === "ExportNamespaceSpecifier") {
        if (source) {
          this.export(context, name, this.imported(source.value, "*", typeOnly), typeOnly);
        }
      } else if (specifier.type === "ExportSpecifier") {
        const { local } = specifier;
        const from = local.type === "Identifier" ? local.name : local.value;
        const only = typeOnly || specifier.exportKind === "type";
        if (source) {
          // Whether the name is a value, a type or both is known only where it is declared.
          this.export(context, name, this.imported(source.value, from, only), only);
          this.exportType(context, name, { specifier: source.value, name: from, typeOnly: only });
          continue;
        }
        const binding = context.scope.lookup(from);
        const type = context.scope.lookupType(from);
        this.exportType(context, name, type);
        if (binding) {
          this.export(context, name, binding.id, only || binding.imported?.typeOnly === true);
        } else if (type === undefined) {
          this.export(context, name, this.reference(from, context), only);
        }
      }
    }
  }

  private exportDefault(node: t.ExportDefaultDeclaration, context: Context): void {
    const { declaration } = node;
    if (declaration.type === "TSDeclareFunction") return;
    if (declaration.type === "TSInterfaceDeclaration") {
      this.declaredType(declaration, context);
      this.exportType(context, "default", context.scope.lookupType(declaration.id.name));
      return;
    }
    let named: string | undefined;
    if (declaration.type === "Identifier") {
      this.exportType(context, "default", context.scope.lookupType(declaration.name));
      // The name of a type alone has no value.
      if (!context.scope.lookup(declaration.name) && context.scope.lookupType(declaration.name)) {
        return;
      }
    }
    const value = this.visit(declaration, context);
    if (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") {
      named = declaration.id?.name;
    }
    if (declaration.type === "ClassDeclaration" && named !== undefined) {
      this.exportType(context, "default", context.scope.lookupType(named));
    }
    this.export(context, "default", named ? this.reference(named, context) : value);
  }
}

/** The facts of a parsed file; throws `LimitReached` at a cap. */
export function extractFacts(file: t.File, patterns: LiteralPatterns = NO_PATTERNS): FileFacts {
  const directives: Directive[] = [];
  for (const comment of file.comments ?? []) {
    const found = directive(comment);
    if (!found) continue;
    if (directives.length >= MAX_DIRECTIVES) throw new LimitReached();
    directives.push(found);
  }
  return { ...new Extraction(patterns).run(file.program), directives };
}
