// Follows clients through the node tables of all files. Every node holds a set of abstract values;
// rounds over all nodes add to the sets until none changes. Then each call chain on a client, and each
// on an unresolved value that is read by a client's name, gives one fact. Names of factories, types,
// accessors and receivers come from the pack (R2); literal text leaves only as an admitted target (R9).
import { globMatches } from "../engine/match.ts";
import type { Confidence, Target } from "../model/enumerations.ts";
import type { CodePack } from "../model/rule.ts";
import type { FileFacts, Member, NodeId, ValueNode } from "./facts.ts";
import type { Module, Resolve } from "./resolve.ts";
import { breathe } from "./walk.ts";

export const MAX_ROUNDS = 50;
/** Abstract values of one node. */
export const MAX_VALUES = 64;
export const MAX_PROJECT_NODES = 5_000_000;
/** Members of one path from a client. */
export const MAX_PATH = 32;
/** Values handed on and members looked at, over all rounds. */
export const MAX_TRACK_STEPS = 200_000_000;
export const MAX_TARGET_LENGTH = 128;
/** Objects, classes and modules looked into on behalf of one another. */
const MAX_NESTED = 200;
/** Nodes computed on behalf of one before the rest waits for the next round. */
const MAX_PULL_DEPTH = 200;
const MAX_CONSTANT_DEPTH = 16;
const YIELD_EVERY = 20_000;

export type CodeFactSource =
  "data-flow" | "type-annotation" | "framework-convention" | "call-shape";

export interface Segment {
  name: string;
  called: boolean;
  /** What each argument is as a name; null for an object, function or class. */
  arguments: (Target | null)[];
}

export interface SdkCall {
  file: string;
  line: number;
  /** From 1. */
  column: number;
  symbol: string | null;
  /** From the client on. */
  segments: Segment[];
  confidence: Confidence;
  source: CodeFactSource;
  /** Of the first called segment with an argument that can be a name; null without one. */
  target: Target | null;
  targetName: string | null;
  /** The normalised call. */
  call: string;
}

/** A call of a factory: `segments` holds its exported name alone and no target is kept. */
export interface FactoryCall extends SdkCall {
  package: string;
}

export interface SourceFile {
  path: string;
  /** One table for a script file, one for each script block of a component. */
  blocks: readonly FileFacts[];
}

export interface TrackLimits {
  rounds: number;
  values: number;
  nodes: number;
  steps: number;
}

export interface TrackOptions {
  pack: Pick<CodePack, "factories" | "client_types" | "accessors" | "receiver_names">;
  files: readonly SourceFile[];
  resolve: Resolve;
  /** Whether the manifest of the file's unit declares the package. */
  declares: (path: string, name: string) => boolean;
  signal?: AbortSignal | undefined;
  limits?: Partial<TrackLimits>;
}

export interface Tracked {
  calls: SdkCall[];
  factories: FactoryCall[];
  /** Which limits were reached, in fixed wording. */
  limited: string[];
}

/** How a value is known, the strongest first. */
const DATA_FLOW = 0;
const ANNOTATION = 1;
const CONVENTION = 2;
const SOURCES: readonly CodeFactSource[] = ["data-flow", "type-annotation", "framework-convention"];

/** A member path from a client. */
interface Path {
  id: number;
  parent: Path | null;
  name: string;
  /** The call node of this member; -1 when it is not called. */
  call: number;
  length: number;
  /** Whether this member or one before it is called. */
  called: boolean;
  /** An awaited result: what is read of it is data, not the client. */
  settled: boolean;
}

type Kind =
  | "client"
  | "holder"
  | "factory"
  | "accessor"
  | "package"
  | "module"
  | "object"
  | "function"
  | "class"
  | "instance"
  | "literal";

interface Value {
  kind: Kind;
  /** A node, a factory or a file, by the kind. */
  ref: number;
  /** A package or a property, by the kind. */
  text: string;
  path: Path | null;
  rank: number;
}

interface Block {
  file: string;
  facts: FileFacts;
  base: number;
}

type Export =
  | { kind: "node"; id: number }
  | { kind: "package"; name: string; exported: string }
  | { kind: "commonjs"; id: number; name: string };

const value = (kind: Kind, ref: number, rank: number, text = "", path: Path | null = null) => ({
  kind,
  ref,
  rank,
  text,
  path,
});

function membersOf(path: Path): Path[] {
  const members: Path[] = [];
  for (let one: Path | null = path; one; one = one.parent) members.unshift(one);
  return members;
}

/** The text of a target that may be shown; null for any other. */
export function targetName(text: string): string | null {
  return text.length <= MAX_TARGET_LENGTH && !/\p{Cc}/u.test(text) ? text : null;
}

class Tracker {
  private readonly options: TrackOptions;
  private readonly limits: TrackLimits;
  private readonly blocks: Block[] = [];
  private readonly files = new Map<string, Block[]>();
  private readonly fileNames: string[] = [];
  private readonly fileIds = new Map<string, number>();
  private readonly owner: Int32Array;
  private readonly seen: Int32Array;
  private readonly values: (Map<string, Value> | undefined)[];
  private readonly paths = new Map<string, Path>();
  private readonly members = new Map<string, Map<string, NodeId[]>>();
  private readonly exports = new Map<string, Export[]>();
  private readonly factoryCalls = new Map<number, { factory: number; rank: number }>();
  private readonly factories = new Map<string, number>();
  private readonly clientTypes: Set<string>;
  private readonly limited = new Set<string>();
  private round = 0;
  private depth = 0;
  private nested = 0;
  private steps = 0;
  private changes = 0;

  constructor(options: TrackOptions) {
    this.options = options;
    this.limits = {
      rounds: MAX_ROUNDS,
      values: MAX_VALUES,
      nodes: MAX_PROJECT_NODES,
      steps: MAX_TRACK_STEPS,
      ...options.limits,
    };
    let total = 0;
    for (const { path, blocks } of options.files) {
      for (const facts of blocks) {
        if (total + facts.nodes.length > this.limits.nodes) {
          this.limited.add(`over ${this.limits.nodes} nodes in the project`);
          continue;
        }
        const block = { file: path, facts, base: total };
        total += facts.nodes.length;
        this.blocks.push(block);
        const own = this.files.get(path);
        if (own) own.push(block);
        else {
          this.files.set(path, [block]);
          this.fileIds.set(path, this.fileNames.push(path) - 1);
        }
      }
    }
    this.owner = new Int32Array(total);
    this.blocks.forEach(({ base, facts }, index) => {
      this.owner.fill(index, base, base + facts.nodes.length);
    });
    this.seen = new Int32Array(total);
    this.values = new Array<Map<string, Value> | undefined>(total);
    options.pack.factories.forEach((one, index) => {
      this.factories.set(JSON.stringify([one.package, one.name]), index);
    });
    this.clientTypes = new Set(
      options.pack.client_types.map((one) => JSON.stringify([one.package, one.name])),
    );
  }

  private blockOf(id: number): Block {
    return this.blocks[this.owner[id] ?? 0] as Block;
  }

  private nodeOf(id: number): ValueNode {
    const { facts, base } = this.blockOf(id);
    return facts.nodes[id - base] as ValueNode;
  }

  private spend(): boolean {
    if (++this.steps <= this.limits.steps) return true;
    this.limited.add(`over ${this.limits.steps} steps`);
    return false;
  }

  // Values.

  private add(id: number, added: Value): void {
    if (!this.spend()) return;
    let found = added;
    const { path } = added;
    if (path && path.call !== -1 && !path.settled) {
      const node = this.nodeOf(id);
      if (node.kind === "call" && node.awaited) {
        found = { ...added, path: this.path(path.parent, path.name, path.call, true) };
      }
    }
    const key = `${found.kind}:${found.ref}:${found.text}:${found.path?.id ?? ""}`;
    const set = (this.values[id] ??= new Map<string, Value>());
    const before = set.get(key);
    if (before && before.rank <= found.rank) return;
    if (!before && set.size >= this.limits.values) {
      this.limited.add(`over ${this.limits.values} values at one place`);
      return;
    }
    set.set(key, found);
    this.changes++;
  }

  /** The values of a node, computed once a round, on demand. */
  private get(id: number): Iterable<Value> {
    if (this.seen[id] !== this.round && this.depth < MAX_PULL_DEPTH) {
      this.seen[id] = this.round;
      this.depth++;
      if (this.spend()) this.compute(id);
      this.depth--;
    }
    return this.values[id]?.values() ?? [];
  }

  private known(id: number): boolean {
    return (this.values[id]?.size ?? 0) > 0;
  }

  private merge(into: number, from: number, rank: number): void {
    for (const one of this.get(from)) {
      this.add(into, one.rank >= rank ? one : { ...one, rank });
    }
  }

  private compute(id: number): void {
    const block = this.blockOf(id);
    const { base, file, facts } = block;
    const local = id - base;
    const node = facts.nodes[local] as ValueNode;
    switch (node.kind) {
      case "import":
        this.imported(id, file, node.specifier, node.name);
        break;
      case "member": {
        for (const object of this.get(base + node.object)) {
          if (node.name !== null) this.member(id, object, node.name, object.rank, new Set());
        }
        if (this.isAccessor(block, node)) this.add(id, value("client", 0, CONVENTION));
        break;
      }
      case "call":
        this.call(id, base, node);
        break;
      case "function":
      case "object":
        this.add(id, value(node.kind, id, DATA_FLOW));
        break;
      case "class":
        this.add(id, value("class", id, DATA_FLOW));
        this.inherit(base, node);
        break;
      case "union":
        for (const one of node.values) this.merge(id, base + one, DATA_FLOW);
        break;
      case "string":
        this.add(id, value("literal", 0, DATA_FLOW));
        break;
      case "instance":
        this.typeNamed(id, file, node.specifier, node.name);
        break;
      case "result":
        for (const of of this.get(base + node.of)) {
          if (of.kind === "class") this.add(id, value("instance", of.ref, of.rank));
          else if (of.kind === "factory") this.made(id, of.ref, Math.max(of.rank, ANNOTATION));
          else if (of.kind === "function") {
            const callee = this.nodeOf(of.ref);
            const start = this.blockOf(of.ref).base;
            if (callee.kind !== "function") continue;
            for (const one of callee.returns) this.merge(id, start + one, of.rank);
          }
        }
        break;
      case "global":
        for (const accessor of this.options.pack.accessors) {
          if (accessor.global === node.name && this.options.declares(file, accessor.module)) {
            this.add(id, value("accessor", 0, CONVENTION));
          }
        }
        break;
      default:
    }
    if (node.type !== undefined) this.merge(id, base + node.type, ANNOTATION);
  }

  private isAccessor({ file, facts }: Block, node: ValueNode & { kind: "member" }): boolean {
    return this.options.pack.accessors.some(({ module, member }) => {
      if (member?.[1] !== node.name) return false;
      const object = facts.nodes[node.object] as ValueNode;
      const name = object.kind === "member" ? object.name : object.label;
      return name === member[0] && this.options.declares(file, module);
    });
  }

  private made(id: number, factory: number, rank: number): void {
    const held = this.options.pack.factories[factory]?.client_in;
    this.add(id, held === undefined ? value("client", 0, rank) : value("holder", 0, rank, held));
  }

  // Modules.

  private factory(id: number, name: string, exported: string): void {
    const index = this.factories.get(JSON.stringify([name, exported]));
    if (index !== undefined) this.add(id, value("factory", index, DATA_FLOW));
  }

  private commonJs(id: number, path: string): void {
    for (const { base, facts } of this.files.get(path) ?? []) {
      if (facts.moduleExports !== null) this.merge(id, base + facts.moduleExports, DATA_FLOW);
    }
  }

  private imported(id: number, file: string, specifier: string, name: string): void {
    const found: Module = this.options.resolve(file, specifier);
    if (found === null) return;
    if (found.kind === "package") {
      if (name === "*") this.add(id, value("package", 0, DATA_FLOW, found.name));
      else this.factory(id, found.name, name);
      return;
    }
    const module = this.fileIds.get(found.path);
    if (module === undefined) return;
    if (name === "*") this.add(id, value("module", module, DATA_FLOW));
    else this.exported(id, found.path, name, DATA_FLOW);
    if (name === "*" || name === "default") this.commonJs(id, found.path);
  }

  private exported(
    id: number,
    path: string,
    name: string,
    rank: number,
    visited = new Set<number>(),
  ): void {
    for (const one of this.sources(path, name, false)) {
      if (one.kind === "node") this.merge(id, one.id, rank);
      else if (one.kind === "package") this.factory(id, one.name, one.exported);
      else {
        for (const object of this.get(one.id)) {
          this.member(id, object, one.name, Math.max(rank, object.rank), new Set(visited));
        }
      }
    }
  }

  /** Where the export of a name comes from, through `export *`. */
  private sources(path: string, name: string, types: boolean): Export[] {
    const key = JSON.stringify([path, name, types]);
    let found = this.exports.get(key);
    if (found !== undefined) return found;
    found = [];
    const visited = new Set([path]);
    const pending = [path];
    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      let here = false;
      const blocks = this.files.get(file) ?? [];
      for (const { base, facts } of blocks) {
        const list = types
          ? facts.types
          : facts.exports.filter((one) => !one.typeOnly && one.name === name);
        for (const one of list) {
          if (!this.spend()) return found;
          if (one.name !== name) continue;
          here = true;
          found.push({ kind: "node", id: base + one.value });
        }
        if (!types && name !== "default" && facts.moduleExports !== null) {
          found.push({ kind: "commonjs", id: base + facts.moduleExports, name });
        }
      }
      if (here || name === "default") continue;
      for (const { facts } of blocks) {
        for (const { specifier, typeOnly } of facts.stars) {
          if (!this.spend()) return found;
          if (typeOnly && !types) continue;
          const module = this.options.resolve(file, specifier);
          if (module?.kind === "package") {
            found.push({ kind: "package", name: module.name, exported: name });
          } else if (module && !visited.has(module.path)) {
            visited.add(module.path);
            pending.push(module.path);
          }
        }
      }
    }
    this.exports.set(key, found);
    return found;
  }

  private typeNamed(id: number, file: string, specifier: string, name: string): void {
    const found = this.options.resolve(file, specifier);
    if (found === null) return;
    const client = (from: string, exported: string): void => {
      if (this.clientTypes.has(JSON.stringify([from, exported]))) {
        this.add(id, value("client", 0, ANNOTATION));
      }
    };
    if (found.kind === "package") {
      client(found.name, name);
      return;
    }
    for (const one of this.sources(found.path, name, true)) {
      if (one.kind === "node") this.merge(id, one.id, ANNOTATION);
      else if (one.kind === "package") client(one.name, one.exported);
    }
  }

  // Members and calls.

  private path(parent: Path | null, name: string, call: number, settled = false): Path {
    const key = JSON.stringify([parent?.id ?? -1, name, call, settled]);
    let found = this.paths.get(key);
    if (found === undefined) {
      found = {
        id: this.paths.size,
        parent,
        name,
        call,
        length: (parent?.length ?? 0) + 1,
        called: call !== -1 || parent?.called === true,
        settled,
      };
      this.paths.set(key, found);
    }
    return found;
  }

  /** The members of one name of an object, or of one side of a class. */
  private named(key: string, list: readonly Member[], name: string): NodeId[] {
    let map = this.members.get(key);
    if (map === undefined) {
      map = new Map<string, NodeId[]>();
      this.members.set(key, map);
      for (const member of list) {
        if (member.name === null) continue;
        const found = map.get(member.name);
        if (found) found.push(member.value);
        else map.set(member.name, [member.value]);
      }
    }
    return map.get(name) ?? [];
  }

  /** Runs one step of a recursion that the project's own structure drives, up to a depth. */
  private nest(step: () => void): void {
    if (this.nested >= MAX_NESTED) {
      this.limited.add(`over ${MAX_NESTED} objects, classes or modules behind one another`);
      return;
    }
    this.nested++;
    step();
    this.nested--;
  }

  private member(
    into: number,
    object: Value,
    name: string,
    rank: number,
    visited: Set<number>,
  ): void {
    if (!this.spend()) return;
    switch (object.kind) {
      case "package":
        this.factory(into, object.text, name);
        break;
      case "module":
        // A module is told apart from a node, which is never negative.
        if (visited.has(-1 - object.ref)) break;
        visited.add(-1 - object.ref);
        this.nest(() => {
          this.exported(into, this.fileNames[object.ref] ?? "", name, rank, visited);
        });
        break;
      case "holder":
        if (name === object.text) this.add(into, value("client", 0, rank));
        break;
      case "client": {
        const { path } = object;
        if (path && (path.settled || (path.call === -1 && path.parent?.called === true))) break;
        if ((path?.length ?? 0) >= MAX_PATH) {
          this.limited.add(`over ${MAX_PATH} members from a client`);
          break;
        }
        this.add(into, value("client", 0, rank, "", this.path(path, name, -1)));
        break;
      }
      case "object":
      case "class":
      case "instance": {
        if (visited.has(object.ref)) break;
        visited.add(object.ref);
        const node = this.nodeOf(object.ref);
        const { base } = this.blockOf(object.ref);
        let list: readonly Member[];
        let rest: readonly NodeId[];
        if (node.kind === "object") {
          list = node.properties;
          rest = node.spreads;
        } else if (node.kind === "class") {
          list = object.kind === "class" ? node.static : node.instance;
          rest = node.superclass === null ? [] : [node.superclass];
        } else break;
        const found = this.named(`${object.kind}:${object.ref}`, list, name);
        for (const one of found) this.merge(into, base + one, rank);
        if (node.kind === "class" && found.length > 0) break;
        for (const one of rest) {
          for (const other of this.get(base + one)) {
            // A spread gives its object's properties; a superclass its own side of the members.
            const as = node.kind === "class" ? { ...other, kind: object.kind } : other;
            if (node.kind === "class" && other.kind !== "class") continue;
            this.nest(() => {
              this.member(into, as, name, Math.max(rank, other.rank), visited);
            });
          }
        }
        break;
      }
      default:
    }
  }

  /** A member that is only read through `this` in a subclass holds what the superclass gives it. */
  private inherit(base: number, node: ValueNode & { kind: "class" }): void {
    const { superclass } = node;
    if (superclass === null) return;
    for (const side of ["instance", "class"] as const) {
      for (const { name, value: held } of side === "class" ? node.static : node.instance) {
        const slot = this.nodeOf(base + held);
        if (name === null || slot.kind !== "union" || slot.values.length > 0) continue;
        if (slot.type !== undefined) continue;
        for (const parent of this.get(base + superclass)) {
          if (parent.kind !== "class") continue;
          this.member(base + held, { ...parent, kind: side }, name, parent.rank, new Set());
        }
      }
    }
  }

  private pass(parameters: readonly NodeId[], base: number, args: readonly number[]): void {
    parameters.forEach((parameter, index) => {
      const argument = args[index];
      // Node 0 of a table stands for a rest parameter and takes nothing.
      if (argument !== undefined && parameter !== 0) {
        this.merge(base + parameter, argument, DATA_FLOW);
      }
    });
  }

  private construct(classId: number, args: readonly number[], visited: Set<number>): void {
    if (visited.has(classId) || !this.spend()) return;
    visited.add(classId);
    const node = this.nodeOf(classId);
    const { base } = this.blockOf(classId);
    if (node.kind !== "class") return;
    if (node.constructorFunction !== null) {
      const constructorFunction = this.nodeOf(base + node.constructorFunction);
      if (constructorFunction.kind === "function") {
        this.pass(constructorFunction.parameters, base, args);
      }
    } else if (node.superclass !== null) {
      for (const parent of this.get(base + node.superclass)) {
        if (parent.kind !== "class") continue;
        this.nest(() => {
          this.construct(parent.ref, args, visited);
        });
      }
    }
  }

  private call(id: number, base: number, node: ValueNode & { kind: "call" }): void {
    const args = node.arguments.map((argument) => base + argument);
    for (const argument of args) this.get(argument);
    for (const callee of this.get(base + node.callee)) {
      if (callee.kind === "factory") {
        this.made(id, callee.ref, callee.rank);
        const before = this.factoryCalls.get(id);
        if (!before || before.rank > callee.rank) {
          this.factoryCalls.set(id, { factory: callee.ref, rank: callee.rank });
        }
      } else if (callee.kind === "accessor") {
        this.add(id, value("client", 0, callee.rank));
      } else if (callee.kind === "function") {
        const target = this.nodeOf(callee.ref);
        const start = this.blockOf(callee.ref).base;
        if (target.kind !== "function") continue;
        this.pass(target.parameters, start, args);
        for (const one of target.returns) this.merge(id, start + one, callee.rank);
      } else if (callee.kind === "class" && node.new) {
        this.add(id, value("instance", callee.ref, callee.rank));
        this.construct(callee.ref, args, new Set());
      } else if (callee.kind === "client") {
        const { path } = callee;
        if (!path || path.call !== -1) continue;
        let looped = false;
        for (let one = path.parent; one; one = one.parent) looped ||= one.call === id;
        if (looped) continue;
        const called = this.path(path.parent, path.name, id);
        this.add(id, value("client", 0, callee.rank, "", called));
      }
    }
  }

  async solve(): Promise<void> {
    const total = this.owner.length;
    for (this.round = 1; this.round <= this.limits.rounds; this.round++) {
      const before = this.changes;
      for (let id = 0; id < total; id++) {
        if (id % YIELD_EVERY === 0) await breathe(this.options.signal);
        this.get(id);
        if (this.steps > this.limits.steps) return;
      }
      if (this.changes === before) return;
    }
    this.limited.add(`no fixed point in ${this.limits.rounds} rounds`);
  }

  // Facts.

  /** The literal a node stands for: its text, or why it is none. Null for what is no name at all. */
  private argument(id: number, depth = 0): { target: Target; name: string | null } | null {
    const dynamic = { target: "dynamic" as const, name: null };
    if (depth >= MAX_CONSTANT_DEPTH) return dynamic;
    const node = this.nodeOf(id);
    const { base } = this.blockOf(id);
    switch (node.kind) {
      case "string": {
        const name = targetName(node.text);
        return { target: name === null ? "unknown" : "static", name };
      }
      case "object":
      case "function":
      case "class":
        return null;
      case "union": {
        const [only, more] = node.values;
        return only !== undefined && more === undefined
          ? this.argument(base + only, depth + 1)
          : dynamic;
      }
      case "import": {
        const module = this.options.resolve(this.blockOf(id).file, node.specifier);
        if (module?.kind !== "module") return dynamic;
        return this.constant(this.sources(module.path, node.name, false), depth);
      }
      case "member": {
        if (node.name === null) return dynamic;
        const [object, more] = [...(this.values[base + node.object]?.values() ?? [])];
        if (!object || more) return dynamic;
        if (object.kind === "module") {
          const path = this.fileNames[object.ref] ?? "";
          return this.constant(this.sources(path, node.name, false), depth);
        }
        if (object.kind !== "object") return dynamic;
        const holder = this.nodeOf(object.ref);
        if (holder.kind !== "object" || holder.spreads.length > 0) return dynamic;
        const found = this.named(`object:${object.ref}`, holder.properties, node.name);
        const [only] = found;
        return found.length === 1 && only !== undefined
          ? this.argument(this.blockOf(object.ref).base + only, depth + 1)
          : dynamic;
      }
      default:
        return dynamic;
    }
  }

  private constant(sources: readonly Export[], depth: number) {
    const [only, more] = sources;
    return only?.kind === "node" && !more
      ? this.argument(only.id, depth + 1)
      : { target: "dynamic" as const, name: null };
  }

  private argumentsOf(call: number): (Target | null)[] {
    const node = this.nodeOf(call);
    const { base } = this.blockOf(call);
    if (node.kind !== "call") return [];
    return node.arguments.map((argument) => this.argument(base + argument)?.target ?? null);
  }

  private fact(
    call: number,
    chain: readonly { name: string; call: number }[],
    rank: number | null,
  ): SdkCall {
    const node = this.nodeOf(call) as ValueNode & { kind: "call" };
    const segments: Segment[] = [];
    let target: Target | null = null;
    let name: string | null = null;
    let normalised = "client";
    for (const segment of chain) {
      const called = segment.call !== -1;
      const args = called ? this.argumentsOf(segment.call) : [];
      segments.push({ name: segment.name, called, arguments: args });
      normalised += `.${segment.name}`;
      if (target !== null || !called) continue;
      const made = this.nodeOf(segment.call) as ValueNode & { kind: "call" };
      const [first] = made.arguments;
      if (first === undefined) continue;
      const found = this.argument(this.blockOf(segment.call).base + first);
      if (found === null) continue;
      ({ target, name } = found);
      normalised += name === null ? "(?)" : `(${JSON.stringify(name)})`;
    }
    return {
      file: this.blockOf(call).file,
      line: node.line,
      column: node.column + 1,
      symbol: node.symbol,
      segments,
      confidence: rank === null ? "possible" : rank === DATA_FLOW ? "certain" : "probable",
      source: rank === null ? "call-shape" : (SOURCES[rank] ?? "call-shape"),
      target,
      targetName: name,
      call: normalised,
    };
  }

  /** The strongest path on which this call node is the last member. */
  private onClient(id: number): { path: Path; rank: number } | null {
    let best: { path: Path; rank: number } | null = null;
    for (const { kind, path, rank } of this.values[id]?.values() ?? []) {
      if (kind !== "client" || path?.call !== id) continue;
      if (!best || rank < best.rank || (rank === best.rank && path.length < best.path.length)) {
        best = { path, rank };
      }
    }
    return best;
  }

  /** The chain of a call on an unresolved value that is read by a client's name. */
  private onReceiver(id: number): { name: string; call: number }[] | null {
    const { base, facts } = this.blockOf(id);
    const chain: { name: string; call: number }[] = [];
    let at = id - base;
    for (let i = 0; i < MAX_PATH; i++) {
      const node = facts.nodes[at] as ValueNode;
      if (node.kind === "call") {
        const callee = facts.nodes[node.callee] as ValueNode;
        if (callee.kind !== "member" || callee.name === null) return null;
        if (node.awaited && chain.length > 0) return null;
        chain.unshift({ name: callee.name, call: base + at });
        at = callee.object;
        continue;
      }
      const name = node.kind === "member" || node.kind === "global" ? node.name : node.label;
      if (
        chain.length > 0 &&
        name !== null &&
        name !== undefined &&
        this.options.pack.receiver_names.some((glob) => globMatches(glob, name))
      ) {
        let called = false;
        for (const [index, segment] of chain.entries()) {
          // As on a client: a member that is not called, after a call, holds data.
          if (index < chain.length - 1 && segment.call === -1 && called) return null;
          called ||= segment.call !== -1;
        }
        return this.known(base + at) ? null : chain;
      }
      if (node.kind === "member" && node.name !== null) {
        chain.unshift({ name: node.name, call: -1 });
        at = node.object;
      } else if (node.kind === "union" && node.type !== undefined && node.values.length === 1) {
        at = node.values[0] as NodeId;
      } else return null;
    }
    return null;
  }

  /** The calls that are written as the receiver of `id`, so that they are not told twice. */
  private receivers(id: number, into: Set<number>): void {
    const { base, facts } = this.blockOf(id);
    let at = (facts.nodes[id - base] as ValueNode & { kind: "call" }).callee;
    for (let i = 0; i < 4 * MAX_PATH; i++) {
      const node = facts.nodes[at] as ValueNode;
      if (node.kind === "member") at = node.object;
      else if (node.kind === "call") {
        into.add(base + at);
        at = node.callee;
      } else if (node.kind === "union" && node.type !== undefined && node.label === undefined) {
        at = node.values[0] ?? 0;
      } else return;
    }
  }

  result(): Tracked {
    const found: { id: number; call: SdkCall }[] = [];
    const factories: FactoryCall[] = [];
    const chained = new Set<number>();
    for (let id = 0; id < this.owner.length; id++) {
      const node = this.nodeOf(id);
      if (node.kind !== "call") continue;
      const made = this.factoryCalls.get(id);
      if (made) {
        const factory = this.options.pack.factories[made.factory];
        if (!factory) continue;
        const fact = this.fact(id, [], made.rank);
        const segment = { name: factory.name, called: true, arguments: this.argumentsOf(id) };
        factories.push({
          ...fact,
          segments: [segment],
          call: factory.name,
          package: factory.package,
        });
        continue;
      }
      const client = this.onClient(id);
      const chain = client ? membersOf(client.path) : this.onReceiver(id);
      // A literal key can be any text; one that could not be shown as a target is no method name.
      if (!chain || chain.some(({ name }) => targetName(name) === null)) continue;
      found.push({ id, call: this.fact(id, chain, client?.rank ?? null) });
      this.receivers(id, chained);
    }
    return {
      calls: found.filter(({ id }) => !chained.has(id)).map(({ call }) => call),
      factories,
      limited: [...this.limited],
    };
  }
}

/** The calls on clients in the files, each with how it is known. */
export async function trackClients(options: TrackOptions): Promise<Tracked> {
  const tracker = new Tracker(options);
  await tracker.solve();
  await breathe(options.signal);
  return tracker.result();
}
