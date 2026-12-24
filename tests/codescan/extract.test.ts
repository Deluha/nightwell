import { afterAll, describe, expect, test } from "vitest";
import {
  MAX_DIRECTIVE_RULES,
  MAX_DIRECTIVES,
  MAX_ARGUMENT_LENGTH,
  MAX_NESTING,
  MAX_NODES,
  type FileFacts,
  type Member,
  type NodeId,
  type ValueNode,
} from "../../src/codescan/facts.ts";
import { createParser, type ParseResult } from "../../src/codescan/parse.ts";
import { extractFacts } from "../../src/codescan/extract.ts";
import type { ScriptLanguage } from "../../src/codescan/script-blocks.ts";
import { parseSource } from "../../src/codescan/syntax.ts";
import { LimitReached } from "../../src/codescan/table.ts";
import { fuzzed } from "./fuzzing.ts";

const parser = createParser();
afterAll(() => parser.close());

// Called here and not in the worker, which would report a fault in the walk as a resource limit.
function factsOf(text: string, language: ScriptLanguage = "ts"): FileFacts {
  return extractFacts(parseSource(text, language));
}

/** A node and what it refers to, in a short form; a node inside itself is "^". */
function show(facts: FileFacts, id: NodeId, seen: readonly NodeId[] = []): string {
  if (seen.includes(id)) return "^";
  const node = facts.nodes[id] as ValueNode;
  const of = (next: NodeId): string => show(facts, next, [...seen, id]);
  const list = (ids: readonly NodeId[]): string => ids.map(of).join(", ");
  const members = (all: readonly Member[]): string[] =>
    all.map(({ name, value }) => `${name ?? "[]"}: ${of(value)}`);
  const type = node.type === undefined ? "" : `<${of(node.type)}>`;
  const shown = ((): string => {
    switch (node.kind) {
      case "import":
        return `${node.typeOnly ? "type " : ""}import(${node.specifier}#${node.name})`;
      case "member":
        return `${of(node.object)}.${node.name ?? "[]"}`;
      case "call":
        return `${node.new ? "new " : ""}${of(node.callee)}(${list(node.arguments)})`;
      case "function":
        return `fn(${list(node.parameters)}) => [${list(node.returns)}]`;
      case "class": {
        const parts = [
          ...(node.superclass === null ? [] : [`extends ${of(node.superclass)}`]),
          ...(node.constructorFunction === null ? [] : [`new: ${of(node.constructorFunction)}`]),
          ...members(node.instance),
          ...members(node.static).map((member) => `static ${member}`),
        ];
        return `class{${parts.join("; ")}}`;
      }
      case "object":
        return `{${[...members(node.properties), ...node.spreads.map((s) => `...${of(s)}`)].join(", ")}}`;
      case "parameter":
        return "param";
      case "union": {
        const values = node.values.map(of);
        return values.length === 1 ? (values[0] ?? "") : `(${values.join(" | ")})`;
      }
      case "string":
        return JSON.stringify(node.text);
      case "instance":
        return `type(${node.specifier}#${node.name})`;
      case "result":
        return `result(${of(node.of)})`;
      case "global":
        return node.name;
      case "unknown":
        return "?";
    }
  })();
  return `${shown}${type}`;
}

function exported(facts: FileFacts, name: string): string {
  const found = facts.exports.filter((one) => one.name === name);
  return found.map(({ value }) => show(facts, value)).join(" & ");
}

const calls = (facts: FileFacts): Extract<ValueNode, { kind: "call" }>[] =>
  facts.nodes.filter((node) => node.kind === "call");

const callsShown = (facts: FileFacts): string[] =>
  facts.nodes.flatMap((node, id) => (node.kind === "call" ? [show(facts, id)] : []));

const M = 'import { make, Client } from "m";\n';

// Each source exports `r`, and the text is what `r` stands for.
test.each<[string, string, string]>([
  ["a named import", 'import { a as r } from "m"; export { r };', "import(m#a)"],
  ["a default import", 'import r from "m"; export { r };', "import(m#default)"],
  ["a namespace import", 'import * as r from "m"; export { r };', "import(m#*)"],
  ["a re-export", 'export { a as r } from "m";', "import(m#a)"],
  ["a re-exported namespace", 'export * as r from "m";', "import(m#*)"],
  ["a member", `${M}export const r = make.a.b;`, "import(m#make).a.b"],
  ["a literal key", `${M}export const r = make["a"][\`b\`];`, "import(m#make).a.b"],
  ["a computed member", `${M}export const r = make[key];`, "import(m#make).[]"],
  [
    "a private member",
    "class A { #c = make(); g() { return this.#c; } } export const r = new A();",
    "new class{#c: make(); g: fn() => [make()]}()",
  ],
  ["a call", `${M}export const r = make("a", 1, ...b);`, 'import(m#make)("a", ?, ?)'],
  ["a construction", `${M}export const r = new make.A();`, "new import(m#make).A()"],
  ["a function", "export function r(a) { return a; }", "fn(param) => [param]"],
  ["an arrow", "export const r = (a) => a.b;", "fn(param) => [param.b]"],
  ["a function expression", "export const r = function f() { return f; };", "fn() => [^]"],
  [
    "returns in blocks",
    "export function r(a) { if (a) { return x; } for (;;) return y; }",
    "fn(param) => [x, y]",
  ],
  [
    "an async function",
    `${M}export async function r() { return await make(); }`,
    "fn() => [import(m#make)()]",
  ],
  ["a generator", "export function* r() { return a; }", "fn() => [?]"],
  [
    "a default parameter",
    `${M}export const r = (a = make()) => a;`,
    "fn(param) => [(param | import(m#make)())]",
  ],
  [
    "a rest parameter",
    "export const r = (a, ...b) => b;",
    "fn(param, ?) => [(?)]".replace("(?)", "?"),
  ],
  ["a destructured parameter", "export const r = ({ a: b }) => b;", "fn(param) => [param.a]"],
  [
    "a reassigned parameter",
    "export const r = (a) => { a = x; return a; };",
    "fn(param) => [(param | x)]",
  ],
  ["a `this` parameter", "export function r(this: T, a) { return a; }", "fn(param) => [param]"],
  [
    "an object",
    `${M}export const r = { a: make, "b": 1, [c]: 2, [3]: 4, ...d };`,
    "{a: import(m#make), b: ?, []: ?, []: ?, ...d}",
  ],
  [
    "object methods and getters",
    "export const r = { a: 1, m() { return this.a; }, get g() { return x; }, set s(v) {} };",
    "{a: ?, m: fn() => [^.a], g: x}",
  ],
  [
    "a class",
    "export class r { a = x; static b = y; m() { return 1; } static n() {} get g() { return z; } }",
    "class{a: x; m: fn() => [?]; g: z; static b: y; static n: fn() => []}",
  ],
  [
    "a constructor and this",
    `${M}export class r { constructor(c) { this.c = c; } g() { return this.c; } }`,
    "class{new: fn(param) => []; c: param; g: fn() => [param]}",
  ],
  [
    "a superclass",
    `${M}class B {} export class r extends B { constructor() { super(make); } g() { return this.c; } }`,
    "class{extends class{}; new: fn() => []; c: (); g: fn() => [()]}",
  ],
  [
    "a parameter property",
    `${M}export class r { constructor(private a: Client, b?: number) {} }`,
    "class{new: fn(param<type(m#Client)>, param) => []; a: param<type(m#Client)>}",
  ],
  [
    "a typed field",
    `${M}export class r { c!: Client; declare d: Client; }`,
    "class{c: ()<type(m#Client)>; d: ()<type(m#Client)>}",
  ],
  ["a static block", "export class r { static { this.a = x; } }", "class{static a: x}"],
  ["a declaration and reassignments", "export let r = a; r = b; if (z) r = c;", "(a | b | c)"],
  ["logical assignments", "export let r; r ||= a; r ??= b; r &&= c;", "(a | b | c)"],
  ["arithmetic assignments", "export let r = a; r += b; r++;", "(a | ?)"],
  ["a conditional", "export const r = x ? a : b;", "(a | b)"],
  ["?? || &&", "export const r = (a ?? b) || (c && d);", "((a | b) | (c | d))"],
  ["a sequence", "export const r = (a, b);", "b"],
  ["object destructuring", "export const { a: { b: r = d } } = o;", "(o.a.b | d)"],
  ["a destructuring rest", "export const { a, ...r } = o;", "{...o}"],
  ["array destructuring", "export const [r = d] = o;", "(? | d)"],
  ["destructuring by assignment", "export let r; ({ a: r } = o); [r] = p;", "(o.a | ?)"],
  ["a string", 'export const r = "a";', '"a"'],
  ["a template", "export const r = `a`;", '"a"'],
  ["a template with an expression", "export const r = `a${b}`;", "?"],
  ["a long string", `export const r = "${"a".repeat(MAX_ARGUMENT_LENGTH + 1)}";`, "?"],
  ["a global", "export const r = window.a;", "window.a"],
  [
    "undefined, a number and a sum",
    "export const r = x ? undefined : y ? 1 : 2 + 3;",
    "(? | (? | ?))".replace("(? | (? | ?))", "?"),
  ],
  ["transparent forms", "export const r = (await a!)?.b?.(c as any) satisfies D;", "a.b(c)"],
  ["an angle assertion", `${M}export const r = <Client>a;`, "a<type(m#Client)>"],
  ["a type import", 'import { Client as C } from "m"; export const r: C = a;', "a<type(m#Client)>"],
  [
    "a namespace type",
    'import * as S from "m"; export const r = a as S.Client<D>;',
    "a<type(m#Client)>",
  ],
  [
    "a default type",
    'import type C from "m"; export const r: C | null | undefined = a;',
    "a<type(m#default)>",
  ],
  ["typeof", `${M}export const r: typeof make = a;`, "a<import(m#make)>"],
  ["ReturnType", `${M}export const r: ReturnType<typeof make> = a;`, "a<result(import(m#make))>"],
  [
    "Awaited",
    `${M}export const r: Awaited<ReturnType<typeof make>> | null = a;`,
    "a<result(import(m#make))>",
  ],
  ["an import type", 'export const r: import("m").Client = a;', "a<type(m#Client)>"],
  ["a shadowed type", `${M}type Client = string; export const r: Client = a;`, "a<?>"],
  ["a type parameter", `${M}export function r<Client>(a: Client) {}`, "fn(param) => []"],
  ["a local type", "type T = { a: B }; export const r: T = a;", "a<{a: ?}>"],
  [
    "a union with a name not followed",
    `${M}export const r: Client | Other = a;`,
    "a<type(m#Client)>",
  ],
  [
    "a return type",
    `${M}export function r(): Client { return a; }`,
    "fn() => [a, ?<type(m#Client)>]",
  ],
  ["a declared constant", `${M}export declare const r: Client;`, "()<type(m#Client)>"],
  ["a typed pattern", `${M}export const { a: r }: Client = o;`, "o<type(m#Client)>.a"],
  ["require", 'export const r = require("m").a;', "import(m#*).a"],
  ["a destructured require", 'const { a: r } = require("m"); export { r };', "import(m#*).a"],
  ["require of a variable", "export const r = require(a);", "require(a)"],
  ["a local require", 'const require = x; export const r = require("m");', 'x("m")'],
  ["import() of a string", 'export const r = await import("m");', "import(m#*)"],
  ["import() of a variable", "export const r = await import(a);", "?"],
  ["import =", 'import r = require("m"); export { r };', "import(m#*)"],
  ["export import =", 'export import r = require("m");', "import(m#*)"],
  ["an entity alias", `${M}import r = make.a.b; export { r };`, "import(m#make).a.b"],
  ["a namespace", "export namespace r { export const a = x; const b = y; }", "{a: x}"],
  ["a dotted namespace", "export namespace r.s { export const a = x; }", "{s: {a: x}}"],
  ["an enum", "export enum r { A = f() }", "?"],
  ["a catch clause", "export let r; try {} catch (e) { r = e; }", "?"],
  ["a loop target", "export let r; for (r of list) {}", "?"],
])("gives %s: %s", (_, source, expected) => {
  expect(exported(factsOf(source), "r")).toBe(expected);
});

describe("exports", () => {
  test("every ESM form", () => {
    const facts = factsOf(`
      import d, { n } from "m";
      import type { T } from "t";
      export * from "a";
      export type * from "b";
      export const one = 1, { two, x: three } = o;
      export function four() {}
      export class Five {}
      export { d, n as six, T };
      export type { U as seven } from "u";
      export { default, default as eight } from "v";
      export type Local = string;
      export interface Other {}
      export default n;`);
    expect(facts.stars).toEqual([
      { specifier: "a", typeOnly: false },
      { specifier: "b", typeOnly: true },
    ]);
    expect(facts.exports.map(({ name, typeOnly }) => `${name}${typeOnly ? "?" : ""}`)).toEqual([
      ...["one", "two", "three", "four", "Five", "d", "six", "T?", "seven?"],
      ...["default", "eight", "default"],
    ]);
    expect(exported(facts, "T")).toBe("type import(t#T)");
    expect(exported(facts, "seven")).toBe("type import(u#U)");
    expect(exported(facts, "eight")).toBe("import(v#default)");
  });

  test.each([
    ["export default function () {}", "fn() => []"],
    ["export default function f() {}", "fn() => []"],
    ["export default class {}", "class{}"],
    ["export default class C {}", "class{}"],
    ["export default { a: b };", "{a: b}"],
  ])("a default: %s", (source, expected) => {
    expect(exported(factsOf(source), "default")).toBe(expected);
  });

  test("a type or an overload that shares a name adds no export", () => {
    const facts = factsOf(`export const a = x; export type a = typeof x;
      export function b(c: string): void; export function b(c) {}`);
    expect(facts.exports.map(({ name }) => name)).toEqual(["a", "b"]);
  });

  test("a type-only import gives no value", () => {
    const facts = factsOf('import type { A } from "m"; export const r = A.b;');
    expect(exported(facts, "r")).toBe("?.b");
  });

  test.each([
    ["module.exports = { a };", "{a: a}"],
    ["export = a;", "a"],
    ["module.exports = a; module.exports = b;", "(a | b)"],
    ["exports = module.exports = a;", "a"],
  ])("the whole of a module: %s", (source, expected) => {
    const facts = factsOf(source);
    expect(show(facts, facts.moduleExports ?? -1)).toBe(expected);
  });

  test("CommonJS names, unless the file binds them", () => {
    const facts = factsOf("exports.a = x; module.exports.b = y;", "js");
    expect([exported(facts, "a"), exported(facts, "b"), facts.moduleExports]).toEqual([
      "x",
      "y",
      null,
    ]);
    const own = factsOf("const exports = {}, module = {}; exports.a = x; module.exports = y;");
    expect([own.exports, own.moduleExports]).toEqual([[], null]);
  });
});

describe("scopes", () => {
  test.each<[string, string, string]>([
    ["an inner block shadows", "const a = x; { const a = y; f(a); } f(a);", "f(y) f(x)"],
    [
      "a parameter shadows",
      "const a = x; ((a) => f(a))(); f(a);",
      "f(param) fn(param) => [f(param)]() f(x)",
    ],
    [
      "a local name hides an import",
      `${M}{ const make = y; make(); } make();`,
      "y() import(m#make)()",
    ],
    ["a function is hoisted", "f(a()); function a() {}", "fn() => []() f(fn() => []())"],
    ["var belongs to the function", "function g() { f(a); if (x) { var a = y; } }", "f(y)"],
    ["var does not leave a function", "function g() { var a = y; } f(a);", "f(a)"],
    ["let stays in its block", "{ let a = y; } f(a);", "f(a)"],
    ["a later const is the one meant", "const g = () => f(a); const a = y;", "f(y)"],
    ["a loop has its own names", "const a = x; for (const a of b) f(a); f(a);", "f(?) f(x)"],
    [
      "a switch is one block",
      "const a = x; switch (b) { case 1: const a = y; case 2: f(a); }",
      "f(y)",
    ],
    ["a catch parameter shadows", "const a = x; try {} catch (a) { f(a); }", "f(?)"],
    [
      "a class expression knows itself",
      "const A = class B { m() { f(B); } };",
      "f(class{m: fn() => []})",
    ],
    [
      "this is unknown in a plain function",
      "class A { a = x; m() { function g() { f(this.a); } const h = () => f(this.a); } }",
      "f(?) f(x)",
    ],
  ])("%s", (_, source, expected) => {
    expect(callsShown(factsOf(source)).join(" ")).toBe(expected);
  });
});

test("calls are found wherever they are written", () => {
  const facts = factsOf(
    `if (a) b(); else while (c()) d: { e(); }
     x = [f(), { [g()]: h() }, \`\${i()}\`, j\`\${k()}\`, -l(), m() + n(), ...o(), yield_];
     @p() class C { @q() r(@s() t) {} [u()] = 1; }
     throw v();
     class D extends w() { static { y(); } }
     declare const z: number; enum E { F = A() }
     label: for (B(); G(); H()) I();
     new J(K);`,
  );
  expect(calls(facts)).toHaveLength(25);
});

test("calls in JSX are found", () => {
  const facts = factsOf("export const A = () => <B c={d()} {...e()}>{f()}</B>;", "tsx");
  expect(calls(facts)).toHaveLength(3);
});

describe("positions and symbols", () => {
  test("a position is that of the file, from where a script block starts", async () => {
    const start = { offset: 100, line: 7, column: 8 };
    const result = await parser.parse({ text: "a();\n  b();", language: "ts", start });
    if (!result.ok) throw new Error(result.reason);
    expect(calls(result.facts).map(({ line, column }) => [line, column])).toEqual([
      [7, 8],
      [8, 2],
    ]);
  });

  test.each<[string, string | null]>([
    ["f();", null],
    ["const v = f();", "v"],
    ["export const v = await f();", "v"],
    ["const { a, b } = f();", null],
    ["const v = useCallback(() => f(), []);", "v"],
    ["function g() { const v = f(); }", "g"],
    ["function g() { list.map(() => f()); }", "g"],
    ["const g = async () => { f(); };", "g"],
    ["const o = { g: () => f() };", "g"],
    ["const o = { g() { f(); } };", "g"],
    ["o.g = function () { f(); };", "g"],
    ["const g = function h() { f(); };", "h"],
    ["class A { g() { f(); } }", "A.g"],
    ["class A { #g() { f(); } }", "A.#g"],
    ["class A { constructor() { f(); } }", "A.constructor"],
    ["class A { g = async () => f(); }", "A.g"],
    ["class A { g = f(); }", "A.g"],
    ["const A = class { g() { f(); } };", "A.g"],
    ["export default function () { f(); }", null],
    ["export default () => f();", null],
  ])("%s is in %s", (source, symbol) => {
    const found = calls(factsOf(source)).find((call) => call.arguments.length === 0);
    expect(found?.symbol).toBe(symbol);
  });
});

describe("directives", () => {
  test("line comments that start with the directive, with the line, the ids and the reason", () => {
    const facts = factsOf(`// nightwell-ignore-next-line code.a.b, db.c.d -- kept -- for now
      a();
      //nightwell-ignore-next-line code.a.b
      // nightwell-ignore-next-line -- why
      // nightwell-ignore-next-line code.a.b --
      /* nightwell-ignore-next-line code.a.b -- block */
      // see nightwell-ignore-next-line
      // another comment`);
    expect(facts.directives).toEqual([
      { line: 1, rules: ["code.a.b", "db.c.d"], reason: "kept -- for now" },
      { line: 3, rules: ["code.a.b"], reason: null },
      { line: 4, rules: [], reason: "why" },
      { line: 5, rules: ["code.a.b"], reason: null },
    ]);
  });

  test("ids past the cap stay together", () => {
    const ids = "a,".repeat(MAX_DIRECTIVE_RULES + 2);
    const [found] = factsOf(`// nightwell-ignore-next-line ${ids}b -- r`).directives;
    expect(found?.rules).toHaveLength(MAX_DIRECTIVE_RULES + 1);
    expect(found?.rules.at(-1)).toBe("a,a,b");
  });
});

// `C` is imported; each source exports `r`, and the text is what `r` stands for.
const T = 'import { Client as C, make } from "m";\nimport * as S from "n";\n';
const C = "type(m#Client)";

test.each<[string, string, string]>([
  [
    "a destructured parameter of a local interface",
    "interface P { c: C } export function r({ c }: P) { return c; }",
    `fn(param<{c: ${C}}>) => [param<{c: ${C}}>.c]`,
  ],
  ["a promised return", "export const r = async (): Promise<C> => x;", `fn() => [x, ?<${C}>]`],
  [
    "a recursive interface",
    "interface N { next: N; c: C } export declare const r: N;",
    `()<{next: ^, c: ${C}}>`,
  ],
  ["a recursive alias", "type A = A | C; export declare const r: A;", `()<(^ | ${C})>`],
  [
    "extends",
    "interface P extends Q, S.Base<D> { a: C } interface Q { b: C } export declare const r: P;",
    `()<{a: ${C}, ...{b: ${C}}, ...type(n#Base)}>`,
  ],
  [
    "an intersection",
    "export declare const r: { a: C } & { b: C };",
    `()<({a: ${C}} | {b: ${C}})>`,
  ],
  ["an indexed access", 'type P = { c: C }; export declare const r: P["c"];', `()<{c: ${C}}.c>`],
  [
    "methods and function types",
    "export declare const r: { get(): C; make: (n: C) => C; get x(): C; set x(v) };",
    `()<{get: fn() => [${C}], make: fn(param<${C}>) => [${C}], x: ${C}}>`,
  ],
  ["wrappers", "export declare const r: Readonly<Partial<NonNullable<Required<C>>>>;", `()<${C}>`],
  [
    "a wrapper the file declares",
    "type Promise<T> = T; export declare const r: Promise<C>;",
    "()<?>",
  ],
  [
    "a local class",
    "class K { c: C } export declare const r: K;",
    `()<result(class{c: ()<${C}>})>`,
  ],
  ["typeof a member", "export declare const r: typeof make.a;", "()<import(m#make).a>"],
  [
    "typeof a type-only import",
    'import type { z } from "z"; export declare const r: typeof z;',
    "()<type import(z#z)>",
  ],
  [
    "a type parameter of an alias",
    "type A<C> = { a: C }; export declare const r: A<D>;",
    "()<{a: ?}>",
  ],
  ["a type parameter of a class", "export class r<C> { a: C }", "class{a: ()}"],
  [
    "a type parameter of a method type",
    "export declare const r: { m<C>(): C };",
    "()<{m: fn() => [?]}>",
  ],
])("a type: %s", (_, source, expected) => {
  expect(exported(factsOf(T + source), "r")).toBe(expected);
});

test("types are exported apart from values", () => {
  const facts = factsOf(`${T}
    export const Same = 1; export type Same = C;
    export interface I { a: C }
    export class K {}
    export type { X, Y as Z } from "p";
    type L = C; export { L, L as M, make };
    export default interface D { a: C }`);
  const types = facts.types.map(({ name, value }) => `${name}: ${show(facts, value)}`);
  expect(types).toEqual([
    `Same: ${C}`,
    `I: {a: ${C}}`,
    "K: result(class{})",
    "X: type(p#X)",
    "Z: type(p#Y)",
    `L: ${C}`,
    `M: ${C}`,
    "make: type(m#make)",
    `default: {a: ${C}}`,
  ]);
  expect(facts.exports.map(({ name }) => name)).toEqual(["Same", "K", "X", "Z", "make"]);
});

test.each([
  ["export default P; interface P {}", []],
  ["export default class K {}", ["default"]],
  ["interface P {} export default P;", []],
])("a default export keeps values and types apart: %s", (source, values) => {
  const facts = factsOf(source);
  expect(facts.exports.map(({ name }) => name)).toEqual(values);
  expect(facts.types.map(({ name }) => name)).toEqual(["default"]);
});

describe("a target that is read and written", () => {
  test.each([
    ["a().p ||= x;", 1],
    ["a()[b()] ??= x;", 2],
    ["x[a(b[c()].d &&= 1)].e ||= 2;", 2],
  ])("records each call once: %s", (source, count) => {
    expect(calls(factsOf(source))).toHaveLength(count);
  });

  test("nested to any depth, calls do not double", () => {
    let source = "x";
    for (let i = 0; i < 40; i++) source = `a(${source}).p ||= 1`;
    expect(calls(factsOf(source))).toHaveLength(40);
  });
});

// Statements in any order and number. The walk may stop at a cap; anything else it throws is a fault.
test("the walk throws nothing but a cap", () => {
  const statements = [
    'import a, { b as c } from "m";',
    'import type { T } from "m";',
    'import * as ns from "n";',
    "export * from 'o';",
    "export type { T as U, c };",
    "export { a as default, b };",
    "export default a;",
    "export = a;",
    "type T = T | ns.X<T> | typeof a.b;",
    'type V<T> = { [k: string]: T; (x): T; m<U>(y: U, ...z): U; get g(): T; ["q"]: V<T>["q"] };',
    "interface I extends I, ns.J<T> { a?: I; b(): this }",
    "declare module 'x' { export const a: T; }",
    "declare global { interface W {} }",
    "namespace N.M { export type T = number; export const a = 1; }",
    "enum E { A = a(), B }",
    "class K<T> extends K { #p: T; static s = this.#p; constructor(private q: T) { super(q); } }",
    "export default class {}",
    "export default function () {}",
    "function f<T>(this: T, { a, ...b }: T = c(), ...d): asserts a is T { return yield; }",
    "const { [a()]: e = 1, ...g }: I = await import('m');",
    "[h.i, this.j, exports.k] = require('m');",
    "a.b().c ??= new d.e(...f, `g${h()}`);",
    "for (const i of j) { var k = i; }",
    "try {} catch ({ l }) {} finally {}",
    "switch (m) { case n(): let o; break; }",
    "label: if (p) q?.r?.(); else <s>t;",
    "x = { y, z: () => this, async *[w]() {}, ...v };",
  ];
  const texts = [
    ...fuzzed(11, statements, 1500),
    ...fuzzed(13, ["const ", "type ", "a", "=", "<", "(", ")", "{", "}", ":", ".", "?"], 600),
  ];
  let walked = 0;
  for (const [i, text] of texts.entries()) {
    let file;
    try {
      file = parseSource(text, i % 2 === 0 ? "ts" : "tsx");
    } catch {
      continue;
    }
    try {
      extractFacts(file);
      walked++;
    } catch (error) {
      if (!(error instanceof LimitReached || error instanceof RangeError)) {
        throw new Error(`the walk failed on ${JSON.stringify(text)}`, { cause: error });
      }
    }
  }
  expect(walked).toBeGreaterThan(500);
});

test("the facts hold no text but names, specifiers and strings within the limit", () => {
  const facts = factsOf(
    `// CANARY_comment
     /* CANARY_block */
     const a = /CANARY_regex/, b = \`CANARY_template \${c}\`, d = "${"CANARY_long".repeat(800)}";
     const e = <p title="kept">CANARY_jsx</p>; type F = "CANARY_type";`,
    "tsx",
  );
  expect(JSON.stringify(facts)).not.toContain("CANARY");
});

const failed: ParseResult = { ok: false, reason: "resource-limit", line: null, column: null };

describe("limits", () => {
  const parse = (text: string) => parser.parse({ text, language: "js" });

  test.each([
    ["a member chain", `a${".b".repeat(100_000)};`],
    ["a sum", `a${"+a".repeat(100_000)};`],
    ["a call chain", `a${"()".repeat(MAX_NESTING + 1)};`],
    ["nodes", "f();".repeat(MAX_NODES + 1)],
    ["list entries", `a = [f(${"b,".repeat(500_000)})];`],
    ["directives", "// nightwell-ignore-next-line\n".repeat(MAX_DIRECTIVES + 1)],
  ])(
    "too much of %s is a resource limit, and the next file is read",
    async (_, text) => {
      expect(await parse(text)).toEqual(failed);
      expect((await parse("a();")).ok).toBe(true);
    },
    30_000,
  );

  test.each([
    ["calls", `${"f(".repeat(1500)}${")".repeat(1500)};`],
    ["members", `a${".b".repeat(1900)};`],
    ["blocks", `${"{".repeat(1500)}a();${"}".repeat(1500)}`],
    ["objects", `x = ${"{a:".repeat(900)}1${"}".repeat(900)};`],
  ])("nesting of %s within the cap is read", async (_, text) => {
    expect((await parse(text)).ok).toBe(true);
  });

  test("a 2 MiB line within the caps is read", async () => {
    const line = 'a = ["b", c.d];'.repeat(Math.floor((2 * 1024 * 1024) / 15));
    expect((await parse(line)).ok).toBe(true);
  }, 30_000);
});

describe("import sites", () => {
  test("records every form that names a module, with where it stands", () => {
    const { imports } = factsOf(`import a from "a";
import "b";
  const c = await import("c");
const d = require("d");
export { x } from "e";
export * from "f";
export * as g from "g";
import h = require("h");`);
    expect(imports.map((one) => `${one.specifier} ${one.line}:${one.column}`)).toEqual([
      ...["a 1:0", "b 2:0", "c 3:18", "d 4:10"],
      ...["e 5:0", "f 6:0", "g 7:0", "h 8:0"],
    ]);
    expect(imports.filter((one) => one.typeOnly)).toEqual([]);
  });

  test("marks the imports that bring types only", () => {
    const { imports } = factsOf(`import type { A } from "a";
import { type B } from "b";
export type { C } from "c";
export type * from "d";
import { type E, f } from "e";
import {} from "f";`);
    expect(imports.map((one) => `${one.specifier}${one.typeOnly ? "?" : ""}`)).toEqual([
      ...["a?", "b?", "c?", "d?", "e", "f"],
    ]);
  });

  test("records no specifier that is not a literal", () => {
    expect(factsOf(`await import(name); require(\`a\${b}\`);`).imports).toEqual([]);
  });
});
