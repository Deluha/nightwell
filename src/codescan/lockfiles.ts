// Only versions leave this module: a lockfile's URLs, hashes and hosts can hold secrets (R9).
import { parsePackageSpecifier } from "./import-maps.ts";
import {
  baseName,
  directoryOf,
  MAX_DEPTH,
  LOCKFILE_LIMITS,
  members,
  overLimit,
  parsed,
  pathWithin,
  readJson,
  refused,
  tooLarge,
  TOO_MANY_ENTRIES,
  type Parsed,
} from "./input.ts";
import type { SdkDependency } from "./manifests.ts";

export type LockedDependency = Pick<SdkDependency, "name" | "declaredAs" | "source" | "range">;
type Versions = Map<string, string>;
/** The locked versions of one unit, its directory given relative to the lockfile's. */
type UnitVersions = (unit: string, dependencies: readonly LockedDependency[]) => Parsed<Versions>;

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const UNKNOWN_VERSION = "its lockfile version is not supported";
const UNKNOWN_SHAPE = "it does not have the shape of its format";
const NO_UNIT = "it does not list the unit";
// No package name, or name and version, is longer; a longer text of a lockfile is not examined.
const MAX_REFERENCE_LENGTH = 512;

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * One own member of an object. Unlike `members` it does not copy the object, which a lockfile can
 * make wide and many units can ask.
 */
function field(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function record(versions: Versions, key: string, version: unknown): void {
  if (typeof version === "string" && version.length <= 128 && SEMVER.test(version)) {
    versions.set(key, version);
  }
}

/** `name<separator>version`, split at the last separator that is not the first character. */
function split(text: string, separator: string): [string, string] | null {
  const at = text.lastIndexOf(separator);
  return at > 0 ? [text.slice(0, at), text.slice(at + 1)] : null;
}

function npmLock(root: Map<string, unknown>): Parsed<UnitVersions> {
  const format = root.get("lockfileVersion");
  if (format === 2 || format === 3) {
    const packages = members(root.get("packages"));
    if (packages === null) return refused(UNKNOWN_SHAPE);
    return parsed((unit, dependencies) => {
      if (!packages.has(unit)) return refused(NO_UNIT);
      const segments = unit === "" ? [] : unit.split("/");
      if (segments.length > MAX_DEPTH) return refused(NO_UNIT);
      const versions: Versions = new Map();
      for (const { name, declaredAs } of dependencies) {
        // The nearest node_modules from the unit up to the lockfile's directory.
        for (let depth = segments.length; depth >= 0; depth--) {
          const key = [...segments.slice(0, depth), "node_modules", declaredAs].join("/");
          const entry = packages.get(key);
          if (!isObject(entry)) continue;
          if ((field(entry, "name") ?? declaredAs) === name) {
            record(versions, declaredAs, field(entry, "version"));
          }
          break;
        }
      }
      return parsed(versions);
    });
  }
  if (format !== 1) return refused(UNKNOWN_VERSION);
  const top = members(root.get("dependencies") ?? {});
  if (top === null) return refused(UNKNOWN_SHAPE);
  // A linked directory is listed by name, with its path as the version.
  const linked = new Map<unknown, Map<string, unknown>>();
  for (const value of top.values()) {
    const entry = members(value);
    const version = entry?.get("version");
    if (entry !== null && !linked.has(version)) linked.set(version, entry);
  }
  return parsed((unit, dependencies) => {
    let own: unknown;
    if (unit !== "") {
      const entry = linked.get(`file:${unit}`);
      if (entry === undefined) return refused(NO_UNIT);
      own = entry.get("dependencies");
    }
    const versions: Versions = new Map();
    for (const { name, declaredAs } of dependencies) {
      const version = field(field(own, declaredAs) ?? top.get(declaredAs), "version");
      if (typeof version !== "string") continue;
      if (name === declaredAs) record(versions, declaredAs, version);
      else {
        const target = parsePackageSpecifier(version);
        if (target?.name === name) record(versions, declaredAs, target.version);
      }
    }
    return parsed(versions);
  });
}

type Outline = Map<string, Outline | string>;

function unquote(text: string): string {
  const quote = text.charAt(0);
  if ((quote !== '"' && quote !== "'") || !text.endsWith(quote) || text.length < 2) return text;
  return text.slice(1, -1);
}

// The `key: value` of a YAML line, or with `classic` the `key value` of a yarn v1 line. A line that
// opens a block has a null value.
function entry(content: string, classic: boolean): [string, string | null] | null {
  if (classic) {
    if (content.endsWith(":")) return [content.slice(0, -1), null];
    const space = content.indexOf(" ");
    return space === -1
      ? null
      : [unquote(content.slice(0, space)), unquote(content.slice(space + 1))];
  }
  const quote = content.charAt(0);
  let from = 0;
  if (quote === '"' || quote === "'") {
    from = content.indexOf(quote, 1);
    if (from === -1) return null;
  }
  let colon = content.indexOf(": ", from);
  if (colon === -1) colon = content.endsWith(":") ? content.length - 1 : -1;
  if (colon === -1) return null;
  const value = content.slice(colon + 1).trim();
  return [unquote(content.slice(0, colon).trim()), value === "" ? null : unquote(value)];
}

/**
 * The indented block mappings that lockfile writers emit, read line by line in linear time: the
 * pack's YAML reader has a far smaller cap, and no other YAML is needed to find a version. Flow
 * values stay text, and lines under a value, list items and `?` keys are passed over.
 */
function outline(text: string, classic: boolean): Parsed<Outline> {
  const root: Outline = new Map();
  const stack: { indent: number; node: Outline | null }[] = [{ indent: -1, node: root }];
  let count = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    let indent = 0;
    while (line.charAt(indent) === " ") indent++;
    const content = line.slice(indent);
    if (content === "" || content.startsWith("#") || content === "---") continue;
    if (++count > LOCKFILE_LIMITS.entries) return refused(TOO_MANY_ENTRIES);
    while ((stack.at(-1)?.indent ?? -1) >= indent) stack.pop();
    const parent = stack.at(-1)?.node ?? null;
    if (parent === null) continue;
    const pair =
      content.startsWith("- ") || content.startsWith("? ") ? null : entry(content, classic);
    const node: Outline | null = pair !== null && pair[1] === null ? new Map() : null;
    if (pair !== null) parent.set(pair[0], pair[1] ?? (node as Outline));
    stack.push({ indent, node });
    if (stack.length > MAX_DEPTH) return refused(`it nests deeper than ${MAX_DEPTH} levels`);
  }
  return parsed(root);
}

const child = (node: Outline | null, key: string): Outline | null => {
  const value = node?.get(key);
  return value === undefined || typeof value === "string" ? null : value;
};

function pnpmLock(root: Outline): Parsed<UnitVersions> {
  const format = root.get("lockfileVersion");
  const major = typeof format === "string" ? format.split(".")[0] : undefined;
  if (major !== "5" && major !== "6" && major !== "9") return refused(UNKNOWN_VERSION);
  return parsed((unit, dependencies) => {
    const importers = child(root, "importers");
    let importer: Outline | null;
    if (importers === null) {
      importer = unit === "" ? root : null;
    } else {
      const key = unit === "" ? "." : unit;
      importer = child(importers, key) ?? (importers.get(key) === "{}" ? new Map() : null);
    }
    if (importer === null) return refused(NO_UNIT);
    const versions: Versions = new Map();
    for (const { name, declaredAs } of dependencies) {
      for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
        const fields = child(importer, field);
        // Version 5 writes the version as the value; later ones under `version`.
        const value = child(fields, declaredAs)?.get("version") ?? fields?.get(declaredAs);
        if (typeof value !== "string") continue;
        // What follows names the peers it was installed with.
        let version = value.split("(")[0] ?? "";
        if (major === "5") version = version.split("_")[0] ?? "";
        if (name === declaredAs && SEMVER.test(version)) record(versions, declaredAs, version);
        else {
          const target = split(version.replace(/^\//, ""), major === "5" ? "/" : "@");
          if (target?.[0] === name) record(versions, declaredAs, target[1]);
        }
      }
    }
    return parsed(versions);
  });
}

function yarnLock(text: string): Parsed<UnitVersions> {
  const classic = /^# yarn lockfile v1\r?$/m.test(text);
  const read = outline(text, classic);
  if (!read.ok) return read;
  if (!classic) {
    const format = child(read.value, "__metadata")?.get("version");
    if (typeof format !== "string" || !/^(?:[4-9]|10)$/.test(format)) {
      return refused(UNKNOWN_VERSION);
    }
  }
  // A header names any number of descriptors, so they are counted before one is split off.
  let count = 0;
  for (const header of read.value.keys()) {
    let at = -2;
    do {
      if (++count > LOCKFILE_LIMITS.entries) return refused(TOO_MANY_ENTRIES);
      at = header.indexOf(", ", at + 2);
    } while (at !== -1);
  }
  const byDescriptor = new Map<string, string>();
  const byName = new Map<string, Set<string>>();
  const workspaces = new Set<string | undefined>();
  for (const [header, block] of read.value) {
    if (header === "__metadata" || typeof block === "string") continue;
    const descriptors = header.split(", ").map((part) => part.replace(/"/g, ""));
    const local = descriptors
      .map((descriptor) => descriptor.indexOf("@workspace:"))
      .findIndex((at) => at !== -1);
    if (local !== -1) {
      workspaces.add(descriptors[local]?.split("@workspace:")[1]);
      continue;
    }
    const version = block.get("version");
    if (typeof version !== "string") continue;
    // The current form also names what was resolved, which an alias makes another package.
    const resolution = block.get("resolution");
    const named =
      typeof resolution === "string"
        ? resolution.slice(0, resolution.slice(0, MAX_REFERENCE_LENGTH).indexOf("@", 1))
        : null;
    for (const descriptor of descriptors) {
      const at = descriptor.indexOf("@", 1);
      if (at === -1) continue;
      const declaredAs = descriptor.slice(0, at);
      const aliased = parsePackageSpecifier(descriptor.slice(at + 1))?.name;
      const resolved =
        named ??
        // `npm:^1.0.0` names a range, not another package.
        (aliased !== undefined && !/^[\d^~<>=*]/.test(aliased) ? aliased : declaredAs);
      byDescriptor.set(descriptor, version);
      if (resolved.length > MAX_REFERENCE_LENGTH) continue;
      const key = `${declaredAs} ${resolved}`;
      byName.set(key, (byName.get(key) ?? new Set()).add(version));
    }
  }
  return parsed((unit, dependencies) => {
    if (workspaces.size > 0 && !workspaces.has(unit === "" ? "." : unit)) return refused(NO_UNIT);
    const versions: Versions = new Map();
    for (const { name, declaredAs, source, range } of dependencies) {
      if (range !== null && (source === "registry" || source === "alias")) {
        const target = source === "alias" ? `npm:${name}@${range}` : range;
        const berry = source === "alias" || classic ? target : `npm:${range}`;
        record(versions, declaredAs, byDescriptor.get(`${declaredAs}@${berry}`));
        continue;
      }
      // Without a range to look up, only a package locked at one version is certain.
      const all = byName.get(`${declaredAs} ${name}`);
      if (all?.size === 1) record(versions, declaredAs, [...all][0]);
    }
    return parsed(versions);
  });
}

function bunLock(root: Map<string, unknown>): Parsed<UnitVersions> {
  const format = root.get("lockfileVersion");
  if (format !== 0 && format !== 1 && format !== 2) return refused(UNKNOWN_VERSION);
  const workspaces = members(root.get("workspaces"));
  const packages = members(root.get("packages"));
  if (workspaces === null || packages === null) return refused(UNKNOWN_SHAPE);
  return parsed((unit, dependencies) => {
    if (!workspaces.has(unit)) return refused(NO_UNIT);
    const own = unit === "" ? undefined : field(workspaces.get(unit), "name");
    const versions: Versions = new Map();
    for (const { name, declaredAs } of dependencies) {
      // A workspace's own copy is listed under its package name.
      const nested =
        typeof own === "string" && own.length <= MAX_REFERENCE_LENGTH
          ? packages.get(`${own}/${declaredAs}`)
          : undefined;
      const found: unknown = nested ?? packages.get(declaredAs);
      const first: unknown = Array.isArray(found) ? found[0] : undefined;
      const target =
        typeof first === "string" && first.length <= MAX_REFERENCE_LENGTH
          ? split(first, "@")
          : null;
      if (target?.[0] === name) record(versions, declaredAs, target[1]);
    }
    return parsed(versions);
  });
}

function parseLock(text: string, file: string): Parsed<UnitVersions> {
  if (tooLarge(text, LOCKFILE_LIMITS.bytes)) return refused(overLimit(LOCKFILE_LIMITS.bytes));
  if (file === "yarn.lock") return yarnLock(text);
  if (file === "pnpm-lock.yaml") {
    const read = outline(text, false);
    return read.ok ? pnpmLock(read.value) : read;
  }
  if (file !== "package-lock.json" && file !== "bun.lock") {
    return refused("its format is not supported");
  }
  const document = readJson(text, { comments: file === "bun.lock", limits: LOCKFILE_LIMITS });
  if (!document.ok) return document;
  const root = members(document.value);
  if (root === null) return refused(UNKNOWN_SHAPE);
  return (file === "bun.lock" ? bunLock : npmLock)(root);
}

/** The locked versions of any unit, from a lockfile that is parsed once. */
export type Lockfile = (
  unitDirectory: string,
  dependencies: readonly LockedDependency[],
) => Parsed<Map<string, string>>;

/** Parses a lockfile. Its format follows from its file name. */
export function openLockfile(text: string, path: string): Parsed<Lockfile> {
  const read = parseLock(text, baseName(path));
  if (!read.ok) return read;
  return parsed((unitDirectory, dependencies) => {
    const unit = pathWithin(directoryOf(path), unitDirectory);
    return unit === null ? refused(NO_UNIT) : read.value(unit, dependencies);
  });
}

/**
 * The locked versions of a unit's dependencies, keyed by the name each is declared under; one the
 * lockfile does not settle is absent.
 */
export function readLockedVersions(
  text: string,
  path: string,
  unitDirectory: string,
  dependencies: readonly LockedDependency[],
): Parsed<Map<string, string>> {
  const lockfile = openLockfile(text, path);
  return lockfile.ok ? lockfile.value(unitDirectory, dependencies) : lockfile;
}
