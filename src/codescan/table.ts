// The table of value nodes while it is built, and the caps on it.
import {
  MAX_ARGUMENT_LENGTH,
  MAX_LINKS,
  MAX_NESTING,
  MAX_NODES,
  MAX_TEXT_LENGTH,
  UNKNOWN,
  type NodeId,
  type ValueNode,
  type ValueShape,
} from "./facts.ts";

/** A cap of facts.ts was reached. */
export class LimitReached extends Error {}

export type NodeOf<K extends ValueShape["kind"]> = Extract<ValueNode, { kind: K }>;

export class Table {
  protected readonly nodes: ValueNode[] = [{ kind: "unknown" }];
  private readonly shared = new Map<string, NodeId>();
  private readonly unionValues = new Map<NodeId, Set<NodeId>>();
  private links = 0;
  private reaches = MAX_LINKS;
  private depth = 0;
  protected longSpecifier = false;
  protected readonly cutSpecifiers = new Set<string>();

  /**
   * The specifier as it is kept; null where it is too long, which is noted. A URL that its query or
   * fragment makes too long is cut before them and noted too: its package is read without them, and
   * only an import map, which matches the whole specifier, can need them.
   */
  protected specifier(written: string): string | null {
    let kept = written;
    if (kept.length > MAX_TEXT_LENGTH && /^https?:\/\//i.test(kept)) {
      [kept = ""] = kept.split(/[?#]/, 1);
    }
    if (kept.length <= MAX_TEXT_LENGTH) {
      if (kept !== written) this.cutSpecifiers.add(kept);
      return kept;
    }
    this.longSpecifier = true;
    return null;
  }

  /** Whether an imported name is too long to keep, which is noted. */
  private tooLong(name: string): boolean {
    const long = name.length > MAX_TEXT_LENGTH;
    this.longSpecifier ||= long;
    return long;
  }

  /** One level deeper into the tree; `leave` undoes it. */
  enter(): void {
    if (++this.depth > MAX_NESTING) throw new LimitReached();
  }

  leave(): void {
    this.depth--;
  }

  add(node: ValueNode): NodeId {
    if (this.nodes.length >= MAX_NODES) throw new LimitReached();
    return this.nodes.push(node) - 1;
  }

  link<T>(list: T[], value: T): void {
    if (++this.links > MAX_LINKS) throw new LimitReached();
    list.push(value);
  }

  /** One node for each distinct shape. */
  private once(node: ValueNode): NodeId {
    const key = JSON.stringify(node);
    let id = this.shared.get(key);
    if (id === undefined) this.shared.set(key, (id = this.add(node)));
    return id;
  }

  node<K extends ValueShape["kind"]>(id: NodeId): NodeOf<K> {
    return this.nodes[id] as NodeOf<K>;
  }

  /** The nodes a node may be, through unions; all asking in one file is capped. */
  reach(id: NodeId): ValueNode[] {
    const seen = new Set([id]);
    const open = [id];
    const found: ValueNode[] = [];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      const node = this.nodes[next] as ValueNode;
      if (node.kind !== "union") found.push(node);
      for (const value of node.kind === "union" ? node.values : []) {
        if (--this.reaches < 0) throw new LimitReached();
        if (!seen.has(value)) open.push(value);
        seen.add(value);
      }
    }
    return found;
  }

  emptyUnion(): NodeId {
    return this.add({ kind: "union", values: [] });
  }

  /** The first name a node is read by stays. */
  label(id: NodeId, name: string): void {
    const node = this.nodes[id];
    if (id !== UNKNOWN && node && name.length <= MAX_TEXT_LENGTH) node.label ??= name;
  }

  push(union: NodeId, value: NodeId): void {
    let seen = this.unionValues.get(union);
    if (seen === undefined) this.unionValues.set(union, (seen = new Set()));
    if (seen.has(value) || value === union) return;
    seen.add(value);
    this.link(this.node<"union">(union).values, value);
  }

  join(held: NodeId, added: NodeId): NodeId {
    const isUnion = this.nodes[held]?.kind === "union";
    const union = isUnion ? held : this.emptyUnion();
    if (!isUnion && held !== UNKNOWN) this.push(union, held);
    if (added !== UNKNOWN) this.push(union, added);
    return union;
  }

  union(values: readonly NodeId[]): NodeId {
    const [first = UNKNOWN] = values;
    if (values.every((value) => value === first)) return first;
    const id = this.emptyUnion();
    for (const value of values) this.push(id, value);
    return id;
  }

  string(text: string): NodeId {
    return text.length > MAX_ARGUMENT_LENGTH ? UNKNOWN : this.once({ kind: "string", text });
  }

  global(name: string): NodeId {
    return name.length > MAX_TEXT_LENGTH || name === "undefined"
      ? UNKNOWN
      : this.once({ kind: "global", name });
  }

  member(object: NodeId, name: string | null): NodeId {
    return this.once({ kind: "member", object, name });
  }

  /** UNKNOWN when a name in it is too long to keep. */
  imported(written: string, name: string, typeOnly: boolean): NodeId {
    const specifier = this.specifier(written);
    return specifier === null || this.tooLong(name)
      ? UNKNOWN
      : this.once({ kind: "import", specifier, name, typeOnly });
  }

  /** What the type exported as `name` from `specifier` denotes. */
  instance(written: string, name: string): NodeId {
    const specifier = this.specifier(written);
    return specifier === null || this.tooLong(name)
      ? UNKNOWN
      : this.once({ kind: "instance", specifier, name });
  }

  /** What calling or constructing `of` gives. */
  result(of: NodeId): NodeId {
    return of === UNKNOWN ? UNKNOWN : this.once({ kind: "result", of });
  }
}
