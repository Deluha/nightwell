// The database object a call of the code names, where that is static and the snapshot holds it.
// Which calls name one, and how, is pack data (R2).
import { pathMatches } from "./match.ts";
import { shownText } from "./shown.ts";
import type { Before, FactoryCall, SdkCall, Segment } from "../codescan/track.ts";
import { RELATION_SUBJECT_KINDS, type Subject } from "../model/finding.ts";
import type { CodePack } from "../model/rule.ts";
import type { CatalogSnapshot } from "../model/snapshot.ts";

export interface LinkedDatabase {
  snapshot: CatalogSnapshot;
  pack: Pick<CodePack, "database_links" | "target_methods" | "key_shapes">;
}

/** Calls looked back at for one link; behind more, nothing is linked. */
const MAX_REACHED = 1000;

/** A JSON array keeps the parts apart whatever text a name holds. */
const keyOf = (...parts: string[]): string => JSON.stringify(parts);

/** The subjects of the snapshot's relations, functions and buckets, built as the database's own are. */
function subjectsOf(snapshot: CatalogSnapshot): Map<string, Subject> {
  const found = new Map<string, Subject>();
  const unnamed = { signature: null, parent: null };
  for (const { kind, schema, name } of snapshot.relations) {
    if (kind === "sequence") continue;
    const subject = { kind: RELATION_SUBJECT_KINDS[kind], schema, name, ...unnamed };
    found.set(keyOf("relation", schema, name), subject);
  }
  for (const { kind, schema, name, signature } of snapshot.routines) {
    if (kind !== "function") continue;
    const key = keyOf("function", schema, name);
    // A call names a function, not one of its overloads.
    const own = found.has(key) ? null : signature;
    found.set(key, { kind: "function", schema, name, signature: own, parent: null });
  }
  for (const { id, name } of snapshot.buckets) {
    const shown = name === "" ? id : name;
    found.set(keyOf("bucket", id), { kind: "bucket", schema: null, name: shown, ...unnamed });
  }
  return found;
}

/**
 * The one object the path of a call names; undefined when it names none, more than one, one that
 * cannot be read or may not be shown, or one the snapshot does not hold.
 */
export function databaseLinks(
  { snapshot, pack }: LinkedDatabase,
  factories: readonly FactoryCall[],
): (call: SdkCall) => Subject | undefined {
  const links = pack.database_links;
  const { listeners } = links;
  const subjects = subjectsOf(snapshot);
  const buckets = new Set(
    pack.target_methods.filter((path) => path.startsWith(`${links.buckets}.`)),
  );
  // Which client a call is made on is not tracked, so one changed default leaves every call without
  // a schema unknown.
  const changed = factories.some(({ segments }) =>
    segments.some(({ values = [] }) =>
      values.some(({ properties }) =>
        links.client_schema_options.some((option) => properties?.has(option)),
      ),
    ),
  );

  const read = (text: string | null | undefined): string | null =>
    typeof text === "string" ? shownText(text, pack.key_shapes) : null;
  const first = (segment: Segment): string | null => read(segment.values?.[0]?.text);

  const relationOrFunction = (kind: string, path: readonly Segment[], last: Segment) => {
    const named = path.find(({ name }) => name === links.schema_member);
    const schema = named ? first(named) : changed ? null : links.default_schema;
    const name = first(last);
    return schema === null || name === null ? null : keyOf(kind, schema, name);
  };

  /**
   * What the last member of a path names, as a key of `subjects`: null where it cannot be told,
   * undefined where it names nothing.
   */
  const namedBy = (path: readonly Segment[]): string | null | undefined => {
    const last = path.at(-1);
    if (!last?.called) return undefined;
    const taken = (patterns: readonly string[]): boolean =>
      patterns.some((pattern) => pathMatches(pattern, path));
    if (taken(links.relations)) return relationOrFunction("relation", path, last);
    if (taken(links.functions)) return relationOrFunction("function", path, last);
    if (buckets.has(path.map(({ name }) => name).join("."))) {
      const id = first(last);
      return id === null ? null : keyOf("bucket", id);
    }
    if (!taken(listeners.paths)) return undefined;
    const [event, filter] = last.values ?? [];
    // An event that cannot be read may be the one that names a relation.
    if (typeof event?.text !== "string") return null;
    if (event.text !== listeners.event) return undefined;
    // A spread or an unread key may replace the schema or the table.
    if (filter?.partial) return null;
    const schema = read(filter?.properties?.get(listeners.schema_key));
    const table = read(filter?.properties?.get(listeners.table_key));
    return schema === null || table === null ? null : keyOf("relation", schema, table);
  };

  const isSchema = (one: SdkCall | null): boolean =>
    one?.segments.at(-1)?.name === links.schema_member;

  // What a reached call adds is read once: many calls can stand behind one merged value.
  const added = new Map<SdkCall, readonly (string | null)[]>();
  const addedBy = ({ segments, before }: SdkCall): (string | null)[] => {
    // With `before`, the calls behind add their own; without it, the path is all there is.
    const ends = before ? [segments.length] : segments.map((_, index) => index + 1);
    return ends.flatMap((end) => {
      const key = namedBy(segments.slice(0, end));
      return key === undefined ? [] : [key];
    });
  };

  /** What the calls behind a merge point reach; null where nothing can be linked through them. */
  interface Behind {
    named: ReadonlySet<string | null>;
    /** The calls reached, kept only where they fill the bound: one more call may then be too many. */
    filled: ReadonlySet<SdkCall> | null;
  }
  // Differing members, or a schema beside another receiver, can change what a name stands for.
  const unclear = ({ mixed, calls }: Before): boolean =>
    mixed || (calls.length > 1 && calls.some(isSchema));

  const walk = (calls: Before["calls"]): Behind | null => {
    const reached = new Set(calls.filter((one) => one !== null));
    const named = new Set<string | null>();
    for (const one of reached) {
      let keys = added.get(one);
      if (!keys) added.set(one, (keys = addedBy(one)));
      for (const key of keys) named.add(key);
      if (named.size > 1 || named.has(null)) return null;
      const { before } = one;
      if (!before) continue;
      if (unclear(before)) return null;
      for (const earlier of before.calls) if (earlier) reached.add(earlier);
      if (reached.size > MAX_REACHED) return null;
    }
    if (reached.size > MAX_REACHED) return null;
    return { named, filled: reached.size === MAX_REACHED ? reached : null };
  };

  // Many calls can stand behind the same ones, so those are walked once.
  const walked = new Map<string, Behind | null>();
  const numbers = new Map<SdkCall | null, number>();
  const numberOf = (one: SdkCall | null): number => {
    let number = numbers.get(one);
    if (number === undefined) numbers.set(one, (number = numbers.size));
    return number;
  };
  const behind = ({ calls }: Before): Behind | null => {
    const key = calls.map(numberOf).join();
    let found = walked.get(key);
    if (found === undefined) walked.set(key, (found = walk(calls)));
    return found;
  };

  return (call) => {
    const named = new Set<string | null>();
    for (let end = 1; end <= call.segments.length; end++) {
      const key = namedBy(call.segments.slice(0, end));
      if (key !== undefined) named.add(key);
    }
    // A value can hold one of several queries, while a path follows one: what the others name counts.
    const { before } = call;
    if (before) {
      if (named.size > 1 || named.has(null) || unclear(before)) return undefined;
      const others = behind(before);
      if (!others || (others.filled && !others.filled.has(call))) return undefined;
      for (const key of others.named) named.add(key);
    }
    const [only, more] = named;
    const found = more === undefined && typeof only === "string" ? subjects.get(only) : undefined;
    return found && { ...found };
  };
}
