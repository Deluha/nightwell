// How the head's configuration differs from the trusted ref's, compared as parsed: every field but
// `label` and `format`, which decide nothing. Pure: nothing here reads or writes a file.
import type { GateChange } from "../model/baseline.ts";
import { canonicalJson, compareText } from "../model/canonical.ts";
import { suppressionName, type Config } from "../model/config.ts";
import type { GateChangeKind } from "../model/enumerations.ts";

export interface ConfigAt {
  config: Config;
  /** Relative to the scanned directory. */
  path: string;
}

const NONE: Config = { schema_version: 1 };

/** The names of the entries of `from` that `other` does not hold. */
function missing<Entry>(
  from: readonly Entry[],
  other: readonly Entry[],
  name: (entry: Entry, index: number) => string,
): string[] {
  const held = new Set(other.map((entry) => canonicalJson(entry)));
  return from.flatMap((entry, i) => (held.has(canonicalJson(entry)) ? [] : [name(entry, i)]));
}

function fieldChanges(trusted: Config, head: Config): GateChange[] {
  const changes: GateChange[] = [];
  const add = (change: GateChangeKind, details: readonly (string | null)[]): void => {
    for (const detail of details) changes.push({ change, detail });
  };
  const differ = (a: unknown, b: unknown): boolean =>
    canonicalJson({ value: a }) !== canonicalJson({ value: b });
  const schemas = (config: Config): string[] | null =>
    config.exposed_schemas === undefined ? null : [...config.exposed_schemas].sort(compareText);
  if (differ(schemas(trusted), schemas(head))) add("exposed-schemas-changed", [null]);
  if (differ(trusted.gate?.fail_on ?? null, head.gate?.fail_on ?? null)) {
    add("threshold-changed", [null]);
  }
  // The order of ignore patterns decides what they ignore.
  if (differ(trusted.ignore ?? [], head.ignore ?? [])) add("ignore-changed", [null]);
  const off = (config: Config) => config.rules_off ?? [];
  add(
    "rule-off-added",
    missing(off(head), off(trusted), (entry) => entry.rule),
  );
  add(
    "rule-off-removed",
    missing(off(trusted), off(head), (entry) => entry.rule),
  );
  const suppressed = (config: Config) => config.suppressions ?? [];
  add("suppression-added", missing(suppressed(head), suppressed(trusted), suppressionName));
  add("suppression-removed", missing(suppressed(trusted), suppressed(head), suppressionName));
  return changes;
}

/** `head` is null when it has no configuration file, "unreadable" when the one it has fails to load. */
export function configChanges(
  trusted: ConfigAt | null,
  head: ConfigAt | null | "unreadable",
): GateChange[] {
  if (head === "unreadable") return [{ change: "config-unreadable", detail: null }];
  const changes: GateChange[] = [];
  if (trusted === null && head !== null) {
    changes.push({ change: "config-added", detail: head.path });
  } else if (trusted !== null && head === null) {
    changes.push({ change: "config-removed", detail: trusted.path });
  } else if (trusted !== null && head !== null && trusted.path !== head.path) {
    changes.push({ change: "config-moved", detail: head.path });
  }
  return [...changes, ...fieldChanges(trusted?.config ?? NONE, head?.config ?? NONE)];
}
