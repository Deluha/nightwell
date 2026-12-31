// The files of a scanned project. Everything in it is hostile: no link is followed, nothing but a
// regular file is opened, every read is bounded and whatever is left out for a limit or a failure is
// a coverage entry.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { compareText } from "../model/canonical.ts";
import type { CoverageStatus, IgnoreSource, SkipReason } from "../model/enumerations.ts";
import { RuntimeError } from "../model/errors.ts";
import type { CoverageEntry } from "../model/snapshot.ts";
import {
  matchesIgnore,
  MAX_IGNORE_FILE_BYTES,
  parseIgnore,
  type IgnoreLayer,
  type IgnorePatterns,
  type StepBudget,
} from "./ignore.ts";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** A lockfile is larger than any file written by hand, so it has its own limit. */
export const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
export const MAX_WANTED_FILES = 50_000;
export const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
/**
 * The steps one walk may spend matching the project's and the configuration's patterns; 50,000 files
 * against 300 ordinary patterns take about an eighth of it.
 */
export const MAX_MATCH_STEPS = 2_000_000_000;
/** The bytes of all `.gitignore` files of one walk; their patterns stay in memory below them. */
export const MAX_TOTAL_IGNORE_BYTES = 2 * 1024 * 1024;
/** How many files or directories one kind of gap names before it only counts them. */
export const MAX_NAMED_GAPS = 20;
/** The entries one walk lists, directories and ignored ones included. */
export const MAX_WALK_ENTRIES = 500_000;
/** How many entries the walk handles before it lets timers and signals run. */
const YIELD_EVERY = 256;
/** And how many matching steps, as one entry against many patterns can cost millions. */
const YIELD_STEPS = 5_000_000;

/** A caller's own reason to stop, such as a deadline: it throws to end the run. */
export type Check = (() => void) | undefined;

export function cancelled(signal: AbortSignal | undefined, check?: Check): void {
  if (signal?.aborted === true) throw new RuntimeError("The scan was cancelled.");
  check?.();
}

/** Lets timers and signals run, then stops if the scan was cancelled. */
export async function breathe(signal: AbortSignal | undefined, check?: Check): Promise<void> {
  await setImmediate();
  cancelled(signal, check);
}

const IGNORE_FILE = ".gitignore";
const FILES_QUERY = "code-files";
const IGNORE_QUERY = "code-ignore-files";
const CHUNK_BYTES = 64 * 1024;

// Each flag is absent on some platforms; the checks around the open stand alone there.
const FLAGS = constants as Partial<typeof constants>;
const OPEN_FLAGS = constants.O_RDONLY | (FLAGS.O_NOFOLLOW ?? 0) | (FLAGS.O_NONBLOCK ?? 0);

export interface WalkLimits {
  fileBytes: number;
  files: number;
  totalBytes: number;
  matchSteps: number;
  ignoreBytes: number;
  entries: number;
}

export interface WalkOptions {
  root: string;
  /** Ignore patterns of the rule pack. */
  defaultPatterns: readonly string[];
  /** Ignore patterns of the project's configuration. */
  configPatterns: readonly string[];
  /** The directory the configuration's patterns are relative to; the root when absent. */
  configDirectory?: string | undefined;
  signal?: AbortSignal | undefined;
  check?: Check;
  /** Whether a file, by its project-relative path, is one the caller reads. */
  wanted: (path: string) => boolean;
  /** A file the caller may read later, when another one names it; it counts toward no gap. */
  linkable?: (path: string) => boolean;
  limits?: Partial<WalkLimits>;
}

export interface ProjectWalk {
  /** The real path of the walked directory. */
  root: string;
  /** The wanted files, project-relative with `/`, in code-unit order. */
  files: readonly string[];
  /** Entries each source skipped; a skipped directory is one. */
  skipped: Readonly<Record<IgnoreSource, number>>;
  /** Symbolic links skipped that no ignore source matched. */
  links: number;
  /**
   * The paths `wanted` takes that are a link or no regular file, which no ignore source matched.
   * They are never opened.
   */
  unopened: readonly string[];
  /**
   * Whether a path below the root is a file that `read` takes (`listed`), is there and is not read,
   * being a link, not a regular file or not reachable (`blocked`), or is no file or is ignored
   * (`absent`); `ignored` is a file that is there and that an ignore source matched.
   */
  find(path: string): "listed" | "blocked" | "ignored" | "absent";
  /** Whether the configuration's patterns ignore the path or a directory above it. */
  configIgnores(path: string, isDirectory: boolean): boolean;
  /** The listed files that `read` could not take in, and why. */
  unread: ReadonlyMap<string, SkipReason>;
  /**
   * Why a file below the root that was not listed was left out. Null when the configuration's
   * patterns ignore it, or when nothing but a directory or nothing at all is there.
   */
  passedOver(path: string): SkipReason | null;
  /**
   * The content of a file that `find` calls listed; null when it was not read, which `coverage` then says.
   * `fileBytes` is the limit of this file where it is not the walk's own.
   */
  read(path: string, fileBytes?: number): Buffer | null;
  /** What listing and reading left out so far. */
  coverage(): CoverageEntry[];
}

interface Gap {
  query: string;
  status: CoverageStatus;
  reason: string;
  named: string[];
  unnamed: number;
}

/** Coverage entries of a bounded number: one group for each fixed reason. */
export class Gaps {
  private readonly groups = new Map<string, Gap>();

  add(query: string, status: CoverageStatus, reason: string, path: string | null = null): void {
    const key = JSON.stringify([query, status, reason]);
    let gap = this.groups.get(key);
    if (gap === undefined) {
      gap = { query, status, reason, named: [], unnamed: 0 };
      this.groups.set(key, gap);
    }
    if (path !== null && gap.named.length < MAX_NAMED_GAPS) gap.named.push(path);
    else gap.unnamed++;
  }

  entries(): CoverageEntry[] {
    return [...this.groups.values()].flatMap(({ query, status, reason, named, unnamed }) => [
      ...named.map((path) => ({ query, status, rows: 1, detail: `${reason}: ${path}` })),
      ...(unnamed === 0
        ? []
        : [
            {
              query,
              status,
              rows: unnamed,
              detail: named.length === 0 ? reason : `${reason}: ${unnamed} more not named`,
            },
          ]),
    ]);
  }
}

type Outcome = { bytes: Buffer } | "too-large" | "unreadable" | "changed";

/**
 * At most `maxBytes` and one more byte of a regular file below the root; none of a file that is
 * already over `refusedOver` when it is opened.
 */
function readBounded(path: string, maxBytes: number, refusedOver = Infinity): Outcome {
  let fd: number;
  try {
    // A parent that was swapped for a link since the listing shows here. One swapped between this
    // check and the open is not seen: O_NOFOLLOW covers the last part only, and Node cannot open
    // relative to a directory descriptor.
    if (realpathSync(dirname(path)) !== dirname(path)) return "changed";
    if (!lstatSync(path).isFile()) return "changed";
    fd = openSync(path, OPEN_FLAGS);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ELOOP" ? "changed" : "unreadable";
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return "changed";
    if (stat.size > refusedOver) return "too-large";
    const chunks: Buffer[] = [];
    let length = 0;
    while (length <= maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, maxBytes + 1 - length));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      chunks.push(chunk.subarray(0, count));
      length += count;
    }
    return { bytes: Buffer.concat(chunks, length) };
  } catch {
    return "unreadable";
  } finally {
    closeSync(fd);
  }
}

type Kind = "directory" | "file" | "link" | "other";

interface Entry {
  path: string;
  kind: Kind;
  /** The `.gitignore` files above the entry, the root's first. */
  layers: readonly IgnoreLayer[];
}

const sortKey = (entry: Entry): string =>
  entry.kind === "directory" ? `${entry.path}/` : entry.path;

function reportCaps(gaps: Gaps, patterns: IgnorePatterns, name: string): void {
  for (const cap of patterns.exceeded) {
    gaps.add(IGNORE_QUERY, "partial", `over the ${cap} cap`, name);
  }
}

/** What one walk may still take in, and the pace at which it yields. */
interface Allowance {
  /** The bytes of `.gitignore` files that may still be compiled. */
  left: number;
  /** The entries that may still be listed. */
  entries: number;
  tick: () => Promise<void>;
}

/** The patterns of a file; "over-total" when it would pass the allowance, and is not compiled. */
function readIgnoreFile(
  absolute: string,
  path: string,
  gaps: Gaps,
  allowance: Allowance,
): IgnorePatterns | "over-total" | null {
  const outcome = readBounded(absolute, MAX_IGNORE_FILE_BYTES);
  if (typeof outcome === "string") {
    const status = outcome === "unreadable" ? "no-privilege" : "partial";
    gaps.add(IGNORE_QUERY, status, "the ignore file cannot be read", path);
    return null;
  }
  const { bytes } = outcome;
  if (bytes.length > allowance.left) return "over-total";
  allowance.left -= bytes.length;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // The cap may cut a character in half; only a file within it is called invalid.
    if (bytes.length <= MAX_IGNORE_FILE_BYTES) {
      gaps.add(IGNORE_QUERY, "partial", "not valid UTF-8", path);
    }
    text = new TextDecoder().decode(bytes);
  }
  const patterns = parseIgnore(text);
  reportCaps(gaps, patterns, path);
  return patterns;
}

/**
 * The entries of one directory in order; null when it cannot be listed, "over-total" when its
 * ignore file passes the allowance, and "over-entries" when it holds more than may still be listed.
 */
async function list(
  root: string,
  directory: string,
  above: readonly IgnoreLayer[],
  gaps: Gaps,
  allowance: Allowance,
): Promise<Entry[] | "over-total" | "over-entries" | null> {
  const absolute = join(root, directory);
  let names: Buffer[];
  try {
    if (realpathSync(absolute) !== absolute) return null;
    names = readdirSync(absolute, { encoding: "buffer" });
  } catch {
    return null;
  }
  if (names.length > allowance.entries) return "over-entries";
  allowance.entries -= names.length;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const found: { path: string; kind: Kind }[] = [];
  let ignoreFile: Kind | null = null;
  for (const bytes of names) {
    await allowance.tick();
    let name: string;
    try {
      name = decoder.decode(bytes);
    } catch {
      gaps.add(FILES_QUERY, "partial", "a name that is not valid UTF-8 was not read");
      continue;
    }
    const path = directory === "" ? name : `${directory}/${name}`;
    let kind: Kind;
    try {
      const stat = lstatSync(join(absolute, name));
      if (stat.isSymbolicLink()) kind = "link";
      else if (stat.isDirectory()) kind = "directory";
      else kind = stat.isFile() ? "file" : "other";
    } catch {
      gaps.add(FILES_QUERY, "no-privilege", "cannot be read", path);
      continue;
    }
    if (name === IGNORE_FILE) ignoreFile = kind;
    found.push({ path, kind });
  }
  let layers = above;
  const ignorePath = directory === "" ? IGNORE_FILE : `${directory}/${IGNORE_FILE}`;
  if (ignoreFile === "file") {
    const patterns = readIgnoreFile(join(absolute, IGNORE_FILE), ignorePath, gaps, allowance);
    if (patterns === "over-total") return patterns;
    if (patterns !== null) layers = [...above, { base: directory, patterns }];
  } else if (ignoreFile === "other") {
    gaps.add(IGNORE_QUERY, "partial", "the ignore file is not a regular file", ignorePath);
  }
  return found
    .map((entry) => ({ ...entry, layers }))
    .sort((a, b) => compareText(sortKey(a), sortKey(b)));
}

/**
 * Patterns relative to `directory`, as `.gitignore` patterns there would apply to the root: from a
 * directory below it, from one above it, and not at all from any other.
 */
function placed(layers: IgnoreLayer[], root: string, directory: string | undefined): IgnoreLayer[] {
  if (directory === undefined) return layers;
  let real: string;
  try {
    real = realpathSync(directory);
  } catch {
    return [];
  }
  const within = (from: string, to: string): string | null => {
    const path = relative(from, to);
    const outside = path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
    return outside ? null : path.split(sep).join("/");
  };
  const below = within(root, real);
  if (below !== null) return layers.map((layer) => ({ ...layer, base: below }));
  const above = within(real, root);
  if (above !== null) return layers.map((layer) => ({ ...layer, prefix: `${above}/` }));
  return [];
}

/**
 * Lists the wanted files below the root's real path, without recursion. A directory or a root that
 * cannot be listed is a gap or, for the root, a `RuntimeError`.
 */
export async function walkProject(options: WalkOptions): Promise<ProjectWalk> {
  const limits: WalkLimits = {
    fileBytes: MAX_FILE_BYTES,
    files: MAX_WANTED_FILES,
    totalBytes: MAX_TOTAL_BYTES,
    matchSteps: MAX_MATCH_STEPS,
    ignoreBytes: MAX_TOTAL_IGNORE_BYTES,
    entries: MAX_WALK_ENTRIES,
    ...options.limits,
  };
  const unreadableRoot = new RuntimeError(
    "The project directory cannot be read. Check the path and its permissions.",
  );
  const gaps = new Gaps();
  cancelled(options.signal, options.check);
  let root: string;
  try {
    root = realpathSync(options.root);
  } catch {
    throw unreadableRoot;
  }
  const fixed = (patterns: readonly string[], name: string): IgnoreLayer[] => {
    const parsed = parseIgnore(patterns.join("\n"));
    reportCaps(gaps, parsed, name);
    return [{ base: "", patterns: parsed }];
  };
  const defaults = fixed(options.defaultPatterns, "the default ignore patterns");
  const configured = placed(
    fixed(options.configPatterns, "the configuration's ignore patterns"),
    root,
    options.configDirectory,
  );

  let ticks = 0;
  const allowance: Allowance = {
    left: limits.ignoreBytes,
    entries: limits.entries,
    tick: async () => {
      if (++ticks % YIELD_EVERY === 0) await breathe(options.signal, options.check);
    },
  };
  // Going on without the patterns would list files the project ignores, so the listing stops.
  const overTotal = (): void => {
    const reason = `over ${limits.ignoreBytes} bytes of ignore files; listing stopped`;
    gaps.add(FILES_QUERY, "limit-exceeded", reason);
  };
  const overEntries = (): void => {
    const reason = `more than ${limits.entries} entries; listing stopped`;
    gaps.add(FILES_QUERY, "limit-exceeded", reason);
  };
  const top = await list(root, "", [], gaps, allowance);
  if (top === null) throw unreadableRoot;
  if (top === "over-total") overTotal();
  if (top === "over-entries") overEntries();
  const pending = typeof top === "string" ? [] : top.reverse();
  const files: string[] = [];
  const unopened: string[] = [];
  const linkable = new Set<string>();
  const ignored = new Map<string, IgnoreSource>();
  const unread = new Map<string, SkipReason>();
  const skipped: Record<IgnoreSource, number> = { default: 0, gitignore: 0, config: 0 };
  let links = 0;
  // The pack's default patterns are not hostile and do not draw on it.
  const budget: StepBudget = { left: limits.matchSteps };
  let yieldAt = budget.left - YIELD_STEPS;
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    await allowance.tick();
    const { path, kind, layers } = entry;
    const isDirectory = kind === "directory";
    // The order here is the order an entry is attributed in; each source is judged on its own, so a
    // project's `!` pattern cannot bring back what the defaults skip.
    if (matchesIgnore(defaults, path, isDirectory)) {
      skipped.default++;
      ignored.set(path, "default");
      continue;
    }
    const source: IgnoreSource | null = matchesIgnore(layers, path, isDirectory, budget)
      ? "gitignore"
      : matchesIgnore(configured, path, isDirectory, budget)
        ? "config"
        : null;
    if (budget.left < 0) {
      const reason = `over ${limits.matchSteps} ignore-matching steps; listing stopped`;
      gaps.add(FILES_QUERY, "limit-exceeded", reason);
      break;
    }
    if (budget.left < yieldAt) {
      yieldAt = budget.left - YIELD_STEPS;
      await breathe(options.signal, options.check);
    }
    if (source !== null) {
      skipped[source]++;
      ignored.set(path, source);
    } else if (kind === "link") {
      links++;
      if (options.wanted(path)) unopened.push(path);
    } else if (isDirectory) {
      const children = await list(root, path, layers, gaps, allowance);
      if (children === "over-total") {
        overTotal();
        break;
      }
      if (children === "over-entries") {
        overEntries();
        break;
      }
      if (children === null) gaps.add(FILES_QUERY, "no-privilege", "cannot be read", path);
      else for (let i = children.length - 1; i >= 0; i--) pending.push(children[i] as Entry);
    } else if (options.wanted(path)) {
      if (kind === "other") {
        unopened.push(path);
        gaps.add(FILES_QUERY, "partial", "not a regular file", path);
      } else if (files.length < limits.files) files.push(path);
      else {
        gaps.add(FILES_QUERY, "limit-exceeded", `more than ${limits.files} files; listing stopped`);
        break;
      }
    } else if (kind === "file" && linkable.size < limits.files && options.linkable?.(path)) {
      linkable.add(path);
    }
  }

  await breathe(options.signal, options.check);
  const listed = new Set(files);
  let total = 0;
  // Of its own, and spent only here; a spent budget ignores nothing more.
  const asked: StepBudget = { left: limits.matchSteps };
  const configIgnores = (path: string, isDirectory: boolean): boolean => {
    const names = path.split("/");
    // Asked of every part, as the walk says of a directory only which source came first.
    return names.some((_, index) =>
      matchesIgnore(
        configured,
        names.slice(0, index + 1).join("/"),
        isDirectory || index < names.length - 1,
        asked,
      ),
    );
  };
  return {
    root,
    files,
    skipped,
    links,
    unopened,
    unread,
    configIgnores,
    passedOver(path) {
      if (configIgnores(path, false)) return null;
      const names = path.split("/");
      let below = "";
      let source: IgnoreSource | undefined;
      for (const [index, name] of names.entries()) {
        below = index === 0 ? name : `${below}/${name}`;
        source ??= ignored.get(below);
      }
      let at = root;
      let link = false;
      for (const [index, name] of names.entries()) {
        at = join(at, name);
        let stat;
        try {
          stat = lstatSync(at);
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          if (code === "ENOENT" || code === "ENOTDIR") return null;
          break;
        }
        if (stat.isSymbolicLink()) {
          link = true;
          break;
        }
        if (index === names.length - 1 && stat.isDirectory()) return null;
      }
      if (source !== undefined) return source === "gitignore" ? "gitignore" : "default-ignore";
      return link ? "link" : "not-read";
    },
    find(path) {
      if (listed.has(path) || linkable.has(path)) return "listed";
      // The path was made by joining names inside the root; a link on the way is not followed.
      let at = root;
      const names = path.split("/");
      let below = "";
      for (const [index, name] of names.entries()) {
        below = index === 0 ? name : `${below}/${name}`;
        if (ignored.has(below)) return "ignored";
        at = join(at, name);
        let stat;
        try {
          stat = lstatSync(at);
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "blocked";
        }
        if (stat.isSymbolicLink()) return "blocked";
        if (index === names.length - 1) return stat.isDirectory() ? "absent" : "blocked";
      }
      return "absent";
    },
    read(path, fileBytes = limits.fileBytes) {
      if (!listed.has(path) && !linkable.has(path)) {
        throw new RuntimeError("A file that the walk did not list cannot be read.");
      }
      const remaining = limits.totalBytes - total;
      const most = Math.min(fileBytes, remaining);
      const outcome = readBounded(join(root, path), most, fileBytes);
      const tooLarge = (): null => {
        unread.set(path, "too-large");
        gaps.add(FILES_QUERY, "limit-exceeded", `over ${fileBytes} bytes`, path);
        return null;
      };
      if (outcome === "too-large") return tooLarge();
      if (outcome === "unreadable") {
        unread.set(path, "not-read");
        gaps.add(FILES_QUERY, "no-privilege", "cannot be read", path);
        return null;
      }
      if (outcome === "changed") {
        unread.set(path, "not-read");
        gaps.add(FILES_QUERY, "partial", "changed while it was scanned", path);
        return null;
      }
      const { bytes } = outcome;
      total = Math.min(limits.totalBytes, total + bytes.length);
      // A file that grew after it was opened.
      if (bytes.length > fileBytes) return tooLarge();
      if (bytes.length > remaining) {
        unread.set(path, "not-read");
        gaps.add(
          FILES_QUERY,
          "limit-exceeded",
          `not read: over ${limits.totalBytes} bytes in total`,
        );
        return null;
      }
      return bytes;
    },
    coverage: () => gaps.entries(),
  };
}
