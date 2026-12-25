// Follows clients through the node tables of all files. Every node holds a set of abstract values;
// rounds over all nodes add to the sets until none changes. Then each call chain on a client, and each
// on an unresolved value that is read by a client's name, gives one fact. Names of factories, types,
// accessors and receivers come from the pack (R2); literal text leaves only as an admitted target (R9).
import { globMatches } from "../engine/match.ts";
import { isIdentifier, shownText } from "../engine/shown.ts";
import { compareText } from "../model/canonical.ts";
import type { Confidence, FactSource, Target } from "../model/enumerations.ts";
import type { CodePack } from "../model/rule.ts";
import type { FileFacts, Member, NodeId, ValueNode } from "./facts.ts";
import type { Module, Resolve } from "./resolve.ts";
import { breathe } from "./walk.ts";

export const MAX_ROUNDS = 50;
/** Abstract values of one node. */
export const MAX_VALUES = 64;
export const MAX_PROJECT_NODES = 5_000_000;
/** Of the lists within nodes and other entries, which are counted apart from them. */
export const MAX_PROJECT_MEMBERS = 10_000_000;
export const overMembers = (limit: number): string => `over ${limit} members in the project`;
/** The gap past the project's limit, here on nodes and where the facts are kept on all entries. */
export const overEntries = (limit: number): string => `over ${limit} entries in the project`;
/** Abstract values of all nodes together, which bounds the memory they take. */
export const MAX_HELD_VALUES = 10_000_000;
/** Members of one path from a client. */
export const MAX_PATH = 32;
/** Values handed on and members looked at, over all rounds. */
export const MAX_TRACK_STEPS = 200_000_000;
/** Objects, classes and modules looked into on behalf of one another. */
const MAX_NESTED = 200;
/** Nodes computed on behalf of one before the rest waits for the next round. */
const MAX_PULL_DEPTH = 200;
const MAX_CONSTANT_DEPTH = 16;
const YIELD_EVERY = 20_000;
const YIELD_LINKING = 256;
/** The members of a promise: a path from a client ends before them. */
const WAITING: ReadonlySet<string> = new Set(["then", "catch", "finally"]);

export type CodeFactSource = Extract<
  FactSource,
  "data-flow" | "type-annotation" | "framework-convention" | "call-shape"
>;

export interface Segment {
  name: string;
  called: boolean;
  /** What each argument is as a name; null for an object, function or class. */
  arguments: (Target | null)[];
  /**
   * The literal text of the arguments, for the argument matcher alone: not enumerable, so that no
   * copy or serialisation of a fact carries it (R9).
   */
  readonly values?: readonly ArgumentValue[];
}

/**
 * `text` is the literal the argument is; `properties` those of an object written as the argument,
 * and `partial` is set where it may hold others: it has a spread or a key that cannot be read.
 */
export interface ArgumentValue {
  text: string | null;
  properties: ReadonlyMap<string, string | null> | null;
  partial: boolean;
}

function segmentOf(
  name: string,
  called: boolean,
  args: (Target | null)[],
  values: ArgumentValue[],
): Segment {
  return Object.defineProperty({ name, called, arguments: args }, "values", { value: values });
}

export interface SdkCall {
  file: string;
  line: number;
  /** From 1. */
  column: number;
  symbol: string | null;
  /** From the client on. */
  segments: Segment[];
  /**
   * The calls on its path that are told on their own, each with the number of segments it covers:
   * what a kept value was made with. Not enumerable, as each holds its own in turn.
   */
  readonly prior?: readonly { length: number; call: SdkCall }[];
  /**
   * Set where its path is not all that can stand behind it: here or behind an earlier call, more
   * than one receiver reaches a call. Not enumerable, as `prior`.
   */
  readonly before?: Before;
  confidence: Confidence;
  source: CodeFactSource;
  /** Of the first segment that the pack names as taking a name; null without one. */
  target: Target | null;
  targetName: string | null;
  /** The normalised call. */
  call: string;
}

export interface Before {
  /** The calls that can stand directly before this one; null where none does. */
  calls: readonly (SdkCall | null)[];
  /** The members between them and this call differ, as in `x ? db.storage : db`. */
  mixed: boolean;
}

/**
 * A call of a factory, or of a framework function that gives no client: `segments` holds its name
 * alone and no target is kept.
 */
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
  held: number;
}

export interface TrackOptions {
  pack: Pick<
    CodePack,
    "factories" | "client_types" | "accessors" | "receiver_names" | "target_methods" | "key_shapes"
  >;
  files: readonly SourceFile[];
  resolve: Resolve;
  /** The files whose exports a file may call without importing them. */
  autoImports?: ((path: string) => readonly string[]) | undefined;
  /** Whether the manifest of the file's unit declares the package. */
  declares: (path: string, name: string) => boolean;
  signal?: AbortSignal | undefined;
  check?: (() => void) | undefined;
  limits?: Partial<TrackLimits>;
}

/** A limit that was reached: which, in fixed wording, and where. */
export interface Limited {
  reason: string;
  file: string;
  /** Null unless it was reached at a call. */
  line: number | null;
}

export interface Tracked {
  calls: SdkCall[];
  factories: FactoryCall[];
  limited: Limited[];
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

/** What an argument is as a name: `name` may be shown, `text` is for the argument matcher alone. */
interface Argument {
  target: Target;
  name: string | null;
  text: string | null;
}

interface Block {
  file: string;
  facts: FileFacts;
  base: number;
}

/**
 * The values of one node, by place. Most nodes have one, which is held alone: a map and a key for each
 * cost more memory than the facts of the file.
 */
type Values = Value | Map<string, Value>;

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

/**
 * What two values of one node have to share to be one. A path from a client is told apart only by its
 * last call, the members read since, and whether it was awaited: a variable that is reassigned from
 * itself would otherwise hold one path for each order of its calls.
 */
function placeOf({ kind, ref, text, path }: Value): string {
  if (kind !== "client" || !path) return `${kind}:${ref}:${text}`;
  const since: string[] = [];
  let at: Path | null = path;
  for (; at && at.call === -1; at = at.parent) since.push(at.name);
  return `client:${at?.call ?? ""}:${JSON.stringify(since)}:${path.settled}`;
}

/**
 * The modules and objects already looked into for one name, each with the best rank it was reached
 * at. It is shared by all branches, so that ways that meet again are walked once and cycles end.
 */
type Visited = Map<string, number>;

/** Whether to look into the value: not yet done, or now reached more strongly. */
function enter(visited: Visited, { kind, ref }: Value, rank: number): boolean {
  const key = `${kind}:${ref}`;
  const before = visited.get(key);
  if (before !== undefined && before <= rank) return false;
  visited.set(key, rank);
  return true;
}

function membersOf(path: Path): Path[] {
  const members: Path[] = [];
  for (let one: Path | null = path; one; one = one.parent) members.unshift(one);
  return members;
}

/** A name is shown only where it is also written as an identifier is. */
function isShownName(name: string, keyShapes: readonly string[]): boolean {
  return isIdentifier(name) && shownText(name, keyShapes) !== null;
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
  private readonly values: (Values | undefined)[];
  private readonly paths = new Map<string, Path>();
  private readonly members = new Map<string, Map<string, NodeId[]>>();
  private readonly exports = new Map<string, Export[]>();
  private readonly factoryCalls = new Map<
    number,
    { package: string; name: string; rank: number }
  >();
  private readonly targetMethods: Set<string>;
  private readonly properties = new Map<number, Map<string, string | null>>();
  private readonly factories = new Map<string, number>();
  /** The global nodes that are called. */
  private readonly calledGlobals = new Set<number>();
  /** For each list of files that give globals: the one that exports a name, null where several do. */
  private readonly autoIndexes = new Map<readonly string[], ReadonlyMap<string, string | null>>();
  /** What `export *` in a file stands for. */
  private readonly starred = new Map<string, readonly NonNullable<Module>[]>();
  /** The block of a file that a name is read by, null where several are. */
  private readonly labels = new Map<string, Map<string, Block | null>>();
  private readonly clientTypes: Set<string>;
  private readonly limited = new Map<string, Limited>();
  /** The node being computed, and the last one whose values changed. */
  private at = 0;
  private changed = 0;
  private round = 0;
  private depth = 0;
  private nested = 0;
  private steps = 0;
  private changes = 0;
  /** The values that all nodes hold. */
  private total = 0;

  constructor(options: TrackOptions) {
    this.options = options;
    this.limits = {
      rounds: MAX_ROUNDS,
      values: MAX_VALUES,
      nodes: MAX_PROJECT_NODES,
      steps: MAX_TRACK_STEPS,
      held: MAX_HELD_VALUES,
      ...options.limits,
    };
    let total = 0;
    for (const { path, blocks } of options.files) {
      for (const facts of blocks) {
        if (total + facts.nodes.length > this.limits.nodes) {
          this.reached(overEntries(this.limits.nodes), path);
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
    for (const { base, facts } of this.blocks) {
      for (const node of facts.nodes) {
        if (node.kind !== "call" || node.new) continue;
        if (facts.nodes[node.callee]?.kind === "global") this.calledGlobals.add(base + node.callee);
      }
    }
    this.owner = new Int32Array(total);
    this.blocks.forEach(({ base, facts }, index) => {
      this.owner.fill(index, base, base + facts.nodes.length);
    });
    this.seen = new Int32Array(total);
    this.values = new Array<Values | undefined>(total);
    this.targetMethods = new Set(options.pack.target_methods);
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

  private reached(reason: string, file: string, line: number | null = null): void {
    const key = JSON.stringify([reason, file]);
    if (!this.limited.has(key)) this.limited.set(key, { reason, file, line });
  }

  private reachedAt(reason: string, id: number): void {
    const node = this.nodeOf(id);
    this.reached(reason, this.blockOf(id).file, node.kind === "call" ? node.line : null);
  }

  private spend(): boolean {
    if (++this.steps <= this.limits.steps) return true;
    this.reachedAt(`over ${this.limits.steps} steps`, this.at);
    return false;
  }

  // Values.

  /**
   * The values of a node as they are now. One that is added while this is read is given too, as the
   * iterator of a map gives it.
   */
  private *held(id: number): Generator<Value, void> {
    const one = this.values[id];
    if (one === undefined) return;
    if (one instanceof Map) {
      yield* one.values();
      return;
    }
    yield one;
    const now = this.values[id];
    if (!(now instanceof Map)) return;
    // The first is the one given above, or what took its place.
    let first = true;
    for (const later of now.values()) {
      if (!first) yield later;
      first = false;
    }
  }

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
    const key = placeOf(found);
    const held = this.values[id];
    let before: Value | undefined;
    if (held instanceof Map) before = held.get(key);
    else if (held && placeOf(held) === key) before = held;
    if (before && !this.better(found, before)) return;
    const size = held instanceof Map ? held.size : held ? 1 : 0;
    if (!before && size >= this.limits.values) {
      this.reachedAt(`over ${this.limits.values} values at one place`, id);
      return;
    }
    if (!before) {
      if (this.total >= this.limits.held) {
        this.reachedAt(`over ${this.limits.held} values in the project`, id);
        return;
      }
      this.total++;
    }
    if (held instanceof Map) held.set(key, found);
    else if (!held || before) this.values[id] = found;
    else {
      this.values[id] = new Map([
        [placeOf(held), held],
        [key, found],
      ]);
    }
    this.changes++;
    this.changed = id;
  }

  /**
   * One order over the values that share a place: the stronger, then the shorter path, then by the
   * members and by where each call is written, so that no order of visits or files decides.
   */
  private better(one: Value, other: Value): boolean {
    if (one.rank !== other.rank) return one.rank < other.rank;
    if (!one.path || !other.path || one.path === other.path) return false;
    if (one.path.length !== other.path.length) return one.path.length < other.path.length;
    let a: Path | null = one.path;
    let b: Path | null = other.path;
    let order = 0;
    // From the last member back, so that the difference nearest the client is the one that stays.
    for (; a && b && a !== b; a = a.parent, b = b.parent) {
      order = this.compareMembers(a, b) || order;
    }
    return order < 0;
  }

  private compareMembers(one: Path, other: Path): number {
    const named = compareText(one.name, other.name);
    if (named !== 0 || one.call === other.call) return named;
    if (one.call === -1 || other.call === -1) return one.call === -1 ? -1 : 1;
    // Within a file the numbers of the nodes follow the source; between files they do not.
    return (
      compareText(this.blockOf(one.call).file, this.blockOf(other.call).file) ||
      one.call - other.call
    );
  }

  /** The values of a node, computed once a round, on demand. */
  private get(id: number): Iterable<Value> {
    if (this.seen[id] !== this.round && this.depth < MAX_PULL_DEPTH) {
      this.seen[id] = this.round;
      this.depth++;
      const outer = this.at;
      this.at = id;
      if (this.spend()) this.compute(id);
      this.at = outer;
      this.depth--;
    }
    return this.held(id);
  }

  private known(id: number): boolean {
    return this.values[id] !== undefined;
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
          if (node.name !== null) this.member(id, object, node.name, object.rank, new Map());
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
        this.global(id, block, node.name);
        break;
      default:
    }
    if (node.type !== undefined) this.merge(id, base + node.type, ANNOTATION);
  }

  /**
   * A name that nothing in the file binds: what a framework gives it, if anything. That is both its own
   * accessor and the export of a project file of that name, so that values only ever grow.
   */
  private global(id: number, block: Block, name: string): void {
    const { file } = block;
    this.options.pack.accessors.forEach((accessor, index) => {
      if (accessor.global === name && this.options.declares(file, accessor.module)) {
        this.add(id, value("accessor", index, CONVENTION));
      }
    });
    if (!this.calledGlobals.has(id)) return;
    const from = this.autoImport(file, name);
    if (from === null || this.isBoundElsewhere(block, name)) return;
    this.exported(id, from, name, CONVENTION);
  }

  /** Whether another script block of the file has the name. */
  private isBoundElsewhere(block: Block, name: string): boolean {
    const blocks = this.files.get(block.file) ?? [];
    if (blocks.length < 2) return false;
    let labels = this.labels.get(block.file);
    if (labels === undefined) {
      labels = new Map();
      this.labels.set(block.file, labels);
      for (const one of blocks) {
        for (const { label } of one.facts.nodes) {
          if (label === undefined) continue;
          const before = labels.get(label);
          labels.set(label, before === undefined || before === one ? one : null);
        }
      }
    }
    const holder = labels.get(name);
    return holder !== undefined && holder !== block;
  }

  private autoImport(file: string, name: string): string | null {
    const files = this.options.autoImports?.(file) ?? [];
    if (files.length === 0) return null;
    let index = this.autoIndexes.get(files);
    if (index === undefined) {
      const built = this.exportersOf(files);
      // A part of the index could name one file where several export the name.
      if (built === null) return null;
      index = built;
      this.autoIndexes.set(files, index);
    }
    return index.get(name) ?? null;
  }

  /**
   * The one file of these that exports each name, itself or through `export *`; null for a name that
   * several do. Built once, so that the work does not grow with the names that are asked for. Null
   * where the steps ran out, which is a coverage gap.
   */
  private exportersOf(files: readonly string[]): Map<string, string | null> | null {
    const index = new Map<string, string | null>();
    for (const path of files) {
      const claim = (name: string): void => {
        const before = index.get(name);
        index.set(name, before === undefined || before === path ? path : null);
      };
      const visited = new Set([path]);
      const pending = [path];
      for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
        for (const { facts } of this.files.get(file) ?? []) {
          for (const one of facts.exports) {
            if (!this.spend()) return null;
            if (!one.typeOnly && one.name !== "default") claim(one.name);
          }
        }
        for (const module of this.starsOf(file)) {
          if (!this.spend()) return null;
          if (module.kind === "package") {
            // What `export *` of a package passes on is known only for the pack's factories.
            for (const one of this.options.pack.factories) {
              if (one.package === module.name) claim(one.name);
            }
          } else if (!visited.has(module.path)) {
            visited.add(module.path);
            pending.push(module.path);
          }
        }
      }
    }
    return index;
  }

  private starsOf(file: string): readonly NonNullable<Module>[] {
    let found = this.starred.get(file);
    if (found === undefined) {
      found = (this.files.get(file) ?? []).flatMap(({ facts }) =>
        facts.stars.flatMap(({ specifier, typeOnly }) =>
          typeOnly ? [] : (this.options.resolve(file, specifier) ?? []),
        ),
      );
      this.starred.set(file, found);
    }
    return found;
  }

  private isAccessor({ file, facts }: Block, node: ValueNode & { kind: "member" }): boolean {
    return this.options.pack.accessors.some(({ module, member, gives }) => {
      if (gives !== "client" || member?.[1] !== node.name) return false;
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

  private factory(id: number, name: string, exported: string, rank = DATA_FLOW): void {
    const index = this.factories.get(JSON.stringify([name, exported]));
    if (index !== undefined) this.add(id, value("factory", index, rank));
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
    visited: Visited = new Map(),
  ): void {
    for (const one of this.sources(path, name, false)) {
      if (one.kind === "node") this.merge(id, one.id, rank);
      else if (one.kind === "package") this.factory(id, one.name, one.exported, rank);
      else {
        for (const object of this.get(one.id)) {
          this.member(id, object, one.name, Math.max(rank, object.rank), visited);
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
      this.reachedAt(`over ${MAX_NESTED} objects, classes or modules behind one another`, this.at);
      return;
    }
    this.nested++;
    step();
    this.nested--;
  }

  private member(into: number, object: Value, name: string, rank: number, visited: Visited): void {
    if (!this.spend()) return;
    switch (object.kind) {
      case "package":
        this.factory(into, object.text, name);
        break;
      case "module":
        if (!enter(visited, object, rank)) break;
        this.nest(() => {
          this.exported(into, this.fileNames[object.ref] ?? "", name, rank, visited);
        });
        break;
      case "holder":
        if (name === object.text) this.add(into, value("client", 0, rank));
        break;
      case "client": {
        const { path } = object;
        if (WAITING.has(name)) break;
        if (path && (path.settled || (path.call === -1 && path.parent?.called === true))) break;
        if ((path?.length ?? 0) >= MAX_PATH) {
          this.reachedAt(`over ${MAX_PATH} members from a client`, this.at);
          break;
        }
        this.add(into, value("client", 0, rank, "", this.path(path, name, -1)));
        break;
      }
      case "object":
      case "class":
      case "instance": {
        if (!enter(visited, object, rank)) break;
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
          this.member(base + held, { ...parent, kind: side }, name, parent.rank, new Map());
        }
      }
    }
  }

  /**
   * Gives the parameters what a call passes. Through a callee that is only reached by a convention, an
   * argument is no surer than the callee.
   */
  private pass(
    parameters: readonly NodeId[],
    base: number,
    args: readonly number[],
    callee: number,
  ): void {
    const rank = callee === CONVENTION ? CONVENTION : DATA_FLOW;
    parameters.forEach((parameter, index) => {
      const argument = args[index];
      // Node 0 of a table stands for a rest parameter and takes nothing.
      if (argument !== undefined && parameter !== 0) {
        this.merge(base + parameter, argument, rank);
      }
    });
  }

  private construct(
    classId: number,
    args: readonly number[],
    visited: Set<number>,
    rank: number,
  ): void {
    if (visited.has(classId) || !this.spend()) return;
    visited.add(classId);
    const node = this.nodeOf(classId);
    const { base } = this.blockOf(classId);
    if (node.kind !== "class") return;
    if (node.constructorFunction !== null) {
      const constructorFunction = this.nodeOf(base + node.constructorFunction);
      if (constructorFunction.kind === "function") {
        this.pass(constructorFunction.parameters, base, args, rank);
      }
    } else if (node.superclass !== null) {
      for (const parent of this.get(base + node.superclass)) {
        if (parent.kind !== "class") continue;
        this.nest(() => {
          this.construct(parent.ref, args, visited, Math.max(rank, parent.rank));
        });
      }
    }
  }

  private record(id: number, from: string, name: string, rank: number): void {
    const before = this.factoryCalls.get(id);
    if (!before || before.rank > rank) this.factoryCalls.set(id, { package: from, name, rank });
  }

  private call(id: number, base: number, node: ValueNode & { kind: "call" }): void {
    const args = node.arguments.map((argument) => base + argument);
    for (const argument of args) this.get(argument);
    for (const callee of this.get(base + node.callee)) {
      if (callee.kind === "factory") {
        this.made(id, callee.ref, callee.rank);
        const factory = this.options.pack.factories[callee.ref];
        if (factory) this.record(id, factory.package, factory.name, callee.rank);
      } else if (callee.kind === "accessor") {
        const accessor = this.options.pack.accessors[callee.ref];
        if (accessor?.gives === "client") this.add(id, value("client", 0, callee.rank));
        else if (accessor) this.record(id, accessor.module, accessor.global ?? "", callee.rank);
      } else if (callee.kind === "function") {
        const target = this.nodeOf(callee.ref);
        const start = this.blockOf(callee.ref).base;
        if (target.kind !== "function") continue;
        this.pass(target.parameters, start, args, callee.rank);
        for (const one of target.returns) this.merge(id, start + one, callee.rank);
      } else if (callee.kind === "class" && node.new) {
        this.add(id, value("instance", callee.ref, callee.rank));
        this.construct(callee.ref, args, new Set(), callee.rank);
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

  /**
   * Resolves what the files import before any value is followed: linking can take long, and ends here
   * soon after an abort. The answers are kept by the resolver.
   */
  async link(): Promise<void> {
    let asked = 0;
    for (const { file, facts } of this.blocks) {
      const specifiers = [
        ...facts.nodes.flatMap((node) =>
          node.kind === "import" || node.kind === "instance" ? [node.specifier] : [],
        ),
        ...facts.stars.map((one) => one.specifier),
        ...facts.imports.map((one) => one.specifier),
      ];
      for (const specifier of specifiers) {
        if (asked++ % YIELD_LINKING === 0) await breathe(this.options.signal, this.options.check);
        this.options.resolve(file, specifier);
      }
    }
  }

  async solve(): Promise<void> {
    const total = this.owner.length;
    for (this.round = 1; this.round <= this.limits.rounds; this.round++) {
      const before = this.changes;
      for (let id = 0; id < total; id++) {
        if (id % YIELD_EVERY === 0) await breathe(this.options.signal, this.options.check);
        this.get(id);
        if (this.steps > this.limits.steps) return;
      }
      if (this.changes === before) return;
    }
    this.reachedAt(`no fixed point in ${this.limits.rounds} rounds`, this.changed);
  }

  // Facts.

  /** The literal a node stands for: its text, or why it is none. Null for what is no name at all. */
  private argument(id: number, depth = 0): Argument | null {
    const dynamic: Argument = { target: "dynamic", name: null, text: null };
    if (depth >= MAX_CONSTANT_DEPTH) return dynamic;
    const node = this.nodeOf(id);
    const { base } = this.blockOf(id);
    switch (node.kind) {
      case "string": {
        const name = shownText(node.text, this.options.pack.key_shapes);
        // The matcher reads the whole literal, line breaks included; only `name` is ever shown (R9).
        return { target: name === null ? "unknown" : "static", name, text: node.text };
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
        const [object, more] = [...this.held(base + node.object)];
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

  private constant(sources: readonly Export[], depth: number): Argument | null {
    const [only, more] = sources;
    return only?.kind === "node" && !more
      ? this.argument(only.id, depth + 1)
      : { target: "dynamic", name: null, text: null };
  }

  private argumentsOf(call: number): (Target | null)[] {
    const node = this.nodeOf(call);
    const { base } = this.blockOf(call);
    if (node.kind !== "call") return [];
    return node.arguments.map((argument) => this.argument(base + argument)?.target ?? null);
  }

  /** The properties of the object a node is, followed through one value; null for no object. */
  private propertiesOf(id: number, depth = 0): Map<string, string | null> | null {
    const node = this.nodeOf(id);
    const { base } = this.blockOf(id);
    if (node.kind === "union") {
      const [only, more] = node.values;
      return only !== undefined && more === undefined && depth < MAX_CONSTANT_DEPTH
        ? this.propertiesOf(base + only, depth + 1)
        : null;
    }
    if (node.kind !== "object") return null;
    let found = this.properties.get(id);
    if (found === undefined) {
      found = new Map();
      this.properties.set(id, found);
      for (const { name, value: held } of node.properties) {
        if (name !== null && this.spend()) {
          found.set(name, this.argument(base + held, depth + 1)?.text ?? null);
        }
      }
    }
    return found;
  }

  private valuesOf(call: number): ArgumentValue[] {
    const node = this.nodeOf(call);
    const { base } = this.blockOf(call);
    if (node.kind !== "call") return [];
    return node.arguments.map((argument) => ({
      text: this.argument(base + argument)?.text ?? null,
      properties: this.propertiesOf(base + argument),
      partial: this.isPartial(base + argument),
    }));
  }

  private isPartial(id: number, depth = 0): boolean {
    const node = this.nodeOf(id);
    if (node.kind === "union") {
      const [only] = node.values;
      return (
        only !== undefined &&
        depth < MAX_CONSTANT_DEPTH &&
        this.isPartial(this.blockOf(id).base + only, depth + 1)
      );
    }
    return (
      node.kind === "object" &&
      (node.spreads.length > 0 || node.properties.some(({ name }) => name === null))
    );
  }

  private shownSymbol(symbol: string | null): string | null {
    const { key_shapes } = this.options.pack;
    return symbol?.split(".").every((part) => isShownName(part, key_shapes)) ? symbol : null;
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
    let path = "";
    for (const segment of chain) {
      const called = segment.call !== -1;
      const args = called ? this.argumentsOf(segment.call) : [];
      const values = called ? this.valuesOf(segment.call) : [];
      // A literal key can be any text; one that may not be shown is no method name.
      const member = isShownName(segment.name, this.options.pack.key_shapes) ? segment.name : "?";
      segments.push(segmentOf(member, called, args, values));
      normalised += `.${member}`;
      path = path === "" ? member : `${path}.${member}`;
      if (target !== null || !called || !this.targetMethods.has(path)) continue;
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
      symbol: this.shownSymbol(node.symbol),
      segments,
      confidence: rank === null ? "possible" : rank === DATA_FLOW ? "certain" : "probable",
      source: rank === null ? "call-shape" : (SOURCES[rank] ?? "call-shape"),
      target,
      targetName: name,
      call: normalised,
    };
  }

  /** The best path on which this call node is the last member. */
  private onClient(id: number): { path: Path; rank: number } | null {
    let best: Value | null = null;
    for (const one of this.held(id)) {
      if (one.kind !== "client" || one.path?.call !== id) continue;
      if (!best || this.better(one, best)) best = one;
    }
    return best?.path ? { path: best.path, rank: best.rank } : null;
  }

  /**
   * Whether what a receiver holds says what it is, so that its name alone does not. Of what is only
   * known by a convention, a client does: anything else can stand beside what is not followed, such
   * as a mock beside a plugin's client.
   */
  private resolved(id: number): boolean {
    for (const { kind, rank } of this.held(id)) {
      if (rank !== CONVENTION || kind === "client") return true;
    }
    return false;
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
        // What waits for the result is no part of the chain.
        if (WAITING.has(callee.name)) return null;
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
        return this.resolved(base + at) ? null : chain;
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

  /** The calls, each linked to the earlier ones on its path. */
  private async withPrior(
    found: readonly { id: number; chain: readonly { call: number }[]; call: SdkCall }[],
  ): Promise<SdkCall[]> {
    const told = new Map(found.map(({ id, call }) => [id, call]));
    const linked: SdkCall[] = [];
    for (const [index, { chain, call }] of found.entries()) {
      if (index % YIELD_EVERY === 0) await breathe(this.options.signal, this.options.check);
      const prior = chain.slice(0, -1).flatMap((segment, index) => {
        const earlier = told.get(segment.call);
        return earlier === undefined ? [] : [{ length: index + 1, call: earlier }];
      });
      linked.push(Object.defineProperty(call, "prior", { value: prior }));
    }
    return linked;
  }

  /** What `Before` tells of one call, with its calls as nodes. */
  private standing(id: number): { calls: Set<number | null>; mixed: boolean } {
    const node = this.nodeOf(id) as ValueNode & { kind: "call" };
    const calls = new Set<number | null>();
    const members = new Set<string>();
    for (const { kind, path } of this.held(this.blockOf(id).base + node.callee)) {
      if (kind !== "client" || path?.call !== -1) continue;
      const since: string[] = [];
      let at: Path | null = path;
      for (; at && at.call === -1; at = at.parent) since.push(at.name);
      calls.add(at?.call ?? null);
      members.add(JSON.stringify(since));
    }
    return { calls, mixed: members.size > 1 };
  }

  /** Sets `before` on the calls that need it, chained ones included. */
  private async setBefore(found: readonly { id: number; call: SdkCall }[]): Promise<void> {
    const told = new Map(found.map(({ id, call }) => [id, call]));
    const standing = new Map<number, ReturnType<Tracker["standing"]>>();
    const after = new Map<number, number[]>();
    const unclear = new Set<number>();
    for (const [index, { id }] of found.entries()) {
      if (index % YIELD_EVERY === 0) await breathe(this.options.signal, this.options.check);
      const one = this.standing(id);
      standing.set(id, one);
      for (const earlier of one.calls) {
        if (earlier === null) continue;
        const later = after.get(earlier);
        if (later) later.push(id);
        else after.set(earlier, [id]);
      }
      if (one.calls.size > 1 || one.mixed) unclear.add(id);
    }
    // A set also gives what is added while it is walked: every call after an unclear one.
    for (const id of unclear) {
      for (const later of after.get(id) ?? []) unclear.add(later);
    }
    for (const id of unclear) {
      const { calls, mixed } = standing.get(id) as ReturnType<Tracker["standing"]>;
      const before: Before = {
        calls: [...calls].flatMap((one) => (one === null ? [null] : (told.get(one) ?? []))),
        mixed,
      };
      Object.defineProperty(told.get(id), "before", { value: before });
    }
  }

  async result(): Promise<Tracked> {
    const found: { id: number; chain: readonly { call: number }[]; call: SdkCall }[] = [];
    const factories: FactoryCall[] = [];
    const chained = new Set<number>();
    for (let id = 0; id < this.owner.length; id++) {
      if (id % YIELD_EVERY === 0) await breathe(this.options.signal, this.options.check);
      const node = this.nodeOf(id);
      if (node.kind !== "call") continue;
      this.at = id;
      const made = this.factoryCalls.get(id);
      if (made) {
        const fact = this.fact(id, [], made.rank);
        const args = this.argumentsOf(id);
        const segment = segmentOf(made.name, true, args, this.valuesOf(id));
        factories.push({
          ...fact,
          segments: [segment],
          call: made.name,
          package: made.package,
        });
        continue;
      }
      const client = this.onClient(id);
      const chain = client ? membersOf(client.path) : this.onReceiver(id);
      if (!chain) continue;
      found.push({ id, chain, call: this.fact(id, chain, client?.rank ?? null) });
      this.receivers(id, chained);
    }
    await this.setBefore(found);
    return {
      calls: await this.withPrior(found.filter(({ id }) => !chained.has(id))),
      factories,
      limited: [...this.limited.values()],
    };
  }
}

/** The calls on clients in the files, each with how it is known. */
export async function trackClients(options: TrackOptions): Promise<Tracked> {
  const tracker = new Tracker(options);
  await tracker.link();
  await tracker.solve();
  return tracker.result();
}
