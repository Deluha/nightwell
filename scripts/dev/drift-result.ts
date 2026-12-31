// The drift watch's one result file: its shape, its writer and its reader. The probe writes it next to
// software nobody here reviewed, so the report's job trusts nothing in it: the reader rebuilds the value
// from checked parts. Node's own modules only, because that job installs nothing.

export const MAX_RESULT_BYTES = 64 * 1024;
const MAX_ITEMS = 20;
const MAX_TEXT = 160;
const MAX_COUNT = 1_000_000;

const DRIFT_OUTCOMES = ["compared", "start-failed", "compare-failed"] as const;
const DRIFT_AREAS = ["versions", "manifest", "rules", "inventory", "snapshot"] as const;

/** The first items of a list, with how many there were. */
interface Listed {
  total: number;
  first: string[];
}

export type DriftArea = (typeof DRIFT_AREAS)[number];

export interface DriftDifference {
  area: DriftArea;
  /** Seen on the newest versions only; in `manifest`, the entries not found. */
  added: Listed;
  /** In the committed files only. */
  removed: Listed;
}

export interface DriftResult {
  format_version: 1;
  outcome: (typeof DRIFT_OUTCOMES)[number];
  cli: string;
  images: string[];
  differences: DriftDifference[];
  /** The areas not compared in full; with `compare-failed`, an empty list means that none was compared. */
  incomplete: DriftArea[];
}

// No backtick and no `@`, so that no text can end a code fence or name an account.
const ALLOWED = String.raw`A-Za-z0-9 _.,:;()[\]{}<>=+*/'|$?-`;
const TEXT = new RegExp(`^[${ALLOWED}]+$`);
const NOT_ALLOWED = new RegExp(`[^${ALLOWED}]`, "g");

/** Text the result may hold: printable, without a fence, an account or an address; cut to its cap. */
export function driftText(value: string): string {
  const safe = value.replace(NOT_ALLOWED, "?").replace(/\/(?=\/)/g, "?");
  return safe.slice(0, MAX_TEXT) || "?";
}

const listed = (total: number, names: readonly string[]): Listed => ({
  total,
  first: names.slice(0, MAX_ITEMS).map(driftText),
});

/**
 * What two sets do not share: how many items each side has alone, and their names, each name once;
 * null when the sets are equal.
 */
export function difference(
  area: DriftDifference["area"],
  committed: Iterable<string>,
  fresh: Iterable<string>,
  nameOf: (item: string) => string = (item) => item,
): DriftDifference | null {
  const before = new Set(committed);
  const after = new Set(fresh);
  const only = (these: Set<string>, others: Set<string>): Listed => {
    const items = [...these].filter((item) => !others.has(item));
    return listed(items.length, [...new Set(items.map(nameOf))].sort());
  };
  const added = only(after, before);
  const removed = only(before, after);
  if (added.total + removed.total === 0) return null;
  return { area, added, removed };
}

/** The file's text, read back by its own reader before it is returned. */
export function writeResult(result: Omit<DriftResult, "format_version">): string {
  const text = JSON.stringify({
    format_version: 1,
    ...result,
    cli: driftText(result.cli),
    images: result.images.slice(0, MAX_ITEMS).map(driftText),
  });
  readResult(text);
  return text;
}

function fail(what: string): never {
  throw new Error(`drift result: ${what}`);
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("not an object");
  if (Object.keys(value).sort().join() !== [...keys].sort().join()) fail("unexpected keys");
  return value as Record<string, unknown>;
}

function list(value: unknown, cap: number): unknown[] {
  if (!Array.isArray(value) || value.length > cap) fail("not a list within its cap");
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_TEXT) fail("not text within its cap");
  if (!TEXT.test(value) || value.includes("//")) fail("text with a character it may not hold");
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  return allowed.find((item) => item === value) ?? fail("a value outside its enumeration");
}

function readListed(value: unknown): Listed {
  const { total, first } = record(value, ["total", "first"]);
  const items = list(first, MAX_ITEMS).map(text);
  if (typeof total !== "number" || !Number.isInteger(total)) fail("a total that is not a number");
  if (total < items.length || total > MAX_COUNT) fail("a total out of range");
  return { total, first: items };
}

/** Reads a result file's text; throws on anything outside the shape, without repeating its content. */
export function readResult(content: string): DriftResult {
  if (Buffer.byteLength(content) > MAX_RESULT_BYTES) fail("over its size cap");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    fail("not JSON");
  }
  const value = record(parsed, [
    "format_version",
    "outcome",
    "cli",
    "images",
    "differences",
    "incomplete",
  ]);
  if (value["format_version"] !== 1) fail("an unknown format version");
  const outcome = oneOf(value["outcome"], DRIFT_OUTCOMES);
  const differences = list(value["differences"], DRIFT_AREAS.length).map((entry) => {
    const { area, added, removed } = record(entry, ["area", "added", "removed"]);
    return {
      area: oneOf(area, DRIFT_AREAS),
      added: readListed(added),
      removed: readListed(removed),
    };
  });
  const incomplete = list(value["incomplete"], DRIFT_AREAS.length).map((area) =>
    oneOf(area, DRIFT_AREAS),
  );
  if (new Set(incomplete).size !== incomplete.length) fail("an area listed twice");
  if (outcome !== "compare-failed" && incomplete.length > 0) {
    fail("areas not compared without a failed comparison");
  }
  if (outcome === "compare-failed" && incomplete.length === 0 && differences.length > 0) {
    fail("differences without a compared area");
  }
  return {
    format_version: 1,
    outcome,
    cli: text(value["cli"]),
    images: list(value["images"], MAX_ITEMS).map(text),
    differences,
    incomplete,
  };
}
