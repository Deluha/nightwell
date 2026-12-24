import {
  directoryOf,
  joinProjectPath,
  members,
  parsed,
  pathWithin,
  readJson,
  refused,
  type Parsed,
} from "./input.ts";

export const MAX_MAP_ENTRIES = 5000;
const MAX_SPECIFIER_LENGTH = 2048;

export interface PackageSpecifier {
  registry: "npm" | "jsr";
  name: string;
  /** The version or range as written; null when none is written or it is not a plain one. */
  version: string | null;
  /** What follows the version, without the leading slash. */
  subpath: string;
}

const PACKAGE_NAME = /^(?:@[^/\s@:\\]+\/)?[^/\s@:\\]+$/;
const REGISTRY_NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLAIN_RANGE = /^[0-9A-Za-z .^~<>=|*+-]+$/;

export function isPackageName(name: string): boolean {
  return name.length <= 214 && PACKAGE_NAME.test(name);
}

/** A name as a package registry writes one; an alias, a virtual module or a loader string is none. */
export function isRegistryName(name: string): boolean {
  return isPackageName(name) && REGISTRY_NAME.test(name);
}

/** A version range or tag that can hold no URL, path or credential. */
export function isPlainRange(range: string): boolean {
  return range.length <= 256 && PLAIN_RANGE.test(range);
}

/** Recognises `npm:<package>@<version>` and `jsr:<package>@<version>`. */
export function parsePackageSpecifier(specifier: string): PackageSpecifier | null {
  if (specifier.length > MAX_SPECIFIER_LENGTH) return null;
  const registry = specifier.startsWith("npm:")
    ? "npm"
    : specifier.startsWith("jsr:")
      ? "jsr"
      : null;
  if (registry === null) return null;
  const segments = specifier.slice(specifier.charAt(4) === "/" ? 5 : 4).split("/");
  const scoped = segments[0]?.startsWith("@") === true;
  const head = segments.slice(0, scoped ? 2 : 1).join("/");
  const at = head.lastIndexOf("@");
  const name = at > 0 ? head.slice(0, at) : head;
  if (!isPackageName(name) || (scoped && !name.includes("/"))) return null;
  const version = at > 0 ? head.slice(at + 1) : "";
  return {
    registry,
    name,
    version: isPlainRange(version) ? version : null,
    subpath: segments.slice(scoped ? 2 : 1).join("/"),
  };
}

export type ImportMapPointer = { kind: "project"; path: string } | { kind: "outside" };

/** Targets are text of the project: they are analysed and never printed. */
export interface ImportMap {
  /** The directory of the file, against which relative targets and scopes resolve. */
  directory: string;
  imports: Map<string, string>;
  /** Keyed by the scope as a project-relative prefix; "" covers the whole project. */
  scopes: Map<string, Map<string, string>>;
  importMap: ImportMapPointer | null;
}

export type Resolution =
  { kind: "path"; path: string } | { kind: "outside" } | { kind: "external"; target: string };

function isRelative(value: string): boolean {
  return value === "." || value === ".." || /^\.{0,2}\//.test(value);
}

function entriesOf(value: unknown): Map<string, string> | null {
  if (value === undefined) return new Map();
  const map = members(value);
  if (map === null) return null;
  const entries = new Map<string, string>();
  for (const [key, target] of map) {
    // A null or non-text target blocks a specifier in a browser; there is nothing to follow.
    if (typeof target === "string") entries.set(key, target);
  }
  return entries;
}

function pointerOf(directory: string, value: string): ImportMapPointer {
  const path = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) ? null : joinProjectPath(directory, value);
  return path === null ? { kind: "outside" } : { kind: "project", path };
}

/** Reads `deno.json`, `deno.jsonc` or an import map file; all may carry comments. */
export function parseImportMap(text: string, path: string): Parsed<ImportMap> {
  const document = readJson(text, { comments: true });
  if (!document.ok) return document;
  const root = members(document.value);
  if (root === null) return refused("it is not an object");
  const directory = directoryOf(path);
  const imports = entriesOf(root.get("imports"));
  const scopeValues = root.get("scopes") === undefined ? new Map() : members(root.get("scopes"));
  if (imports === null || scopeValues === null) return refused("its import map is not an object");
  let count = imports.size;
  const scopes = new Map<string, Map<string, string>>();
  for (const [key, value] of scopeValues as Map<string, unknown>) {
    const entries = entriesOf(value);
    if (entries === null) return refused("its import map is not an object");
    count += entries.size + 1;
    // A scope that is a URL or leaves the project covers no file of it.
    const joined = isRelative(key) ? joinProjectPath(directory, key) : null;
    if (joined === null) continue;
    const prefix = joined !== "" && (key.endsWith("/") || key === ".") ? `${joined}/` : joined;
    scopes.set(prefix, entries);
  }
  if (count > MAX_MAP_ENTRIES) return refused("its import map has too many entries");
  const pointer = root.get("importMap");
  return parsed({
    directory,
    imports,
    scopes,
    importMap: typeof pointer === "string" ? pointerOf(directory, pointer) : null,
  });
}

function targetIn(entries: Map<string, string>, specifier: string): string | null {
  const exact = entries.get(specifier);
  if (exact !== undefined) return exact;
  // Longest prefix first: every slash of the specifier, from the right.
  for (let i = specifier.lastIndexOf("/"); i >= 0; i = specifier.lastIndexOf("/", i - 1)) {
    const target = entries.get(specifier.slice(0, i + 1));
    if (target?.endsWith("/") === true) return target + specifier.slice(i + 1);
    if (i === 0) break;
  }
  return null;
}

const sortedScopes = new WeakMap<ImportMap, string[]>();

/** The scopes of a map, most specific first; sorted once, as every specifier asks. */
function longestFirst(map: ImportMap): string[] {
  let scopes = sortedScopes.get(map);
  if (scopes === undefined) {
    scopes = [...map.scopes.keys()].sort((a, b) => b.length - a.length);
    sortedScopes.set(map, scopes);
  }
  return scopes;
}

/** The entries that apply to `referrer`: the scopes that cover it, most specific first, then the top. */
function entriesFor(map: ImportMap, referrer: string): Map<string, string>[] {
  const covering = longestFirst(map).filter((scope) =>
    scope === "" || scope.endsWith("/")
      ? pathWithin(scope.slice(0, -1), referrer) !== null
      : referrer === scope,
  );
  return [...covering.flatMap((scope) => map.scopes.get(scope) ?? []), map.imports];
}

const keyStems = new WeakMap<Map<string, string>, Set<string>>();

/**
 * Each key up to its query or fragment, read once, as every file asks. A key with neither that ends in
 * `/` is left out: as a prefix it matches a URL the same with or without them.
 */
function stemsOf(entries: Map<string, string>): Set<string> {
  let stems = keyStems.get(entries);
  if (stems === undefined) {
    stems = new Set();
    for (const key of entries.keys()) {
      const [stem = ""] = key.split(/[?#]/, 1);
      if (stem !== key || !key.endsWith("/")) stems.add(stem);
    }
    keyStems.set(entries, stems);
  }
  return stems;
}

/**
 * Whether a key that applies to `referrer` is one of these URLs, with or without a query or fragment,
 * so that the map may not treat the whole specifier as it does the URL that was kept of it.
 */
export function mayNameWhole(map: ImportMap, referrer: string, urls: readonly string[]): boolean {
  return entriesFor(map, referrer).some((entries) => {
    const stems = stemsOf(entries);
    return urls.some((url) => stems.has(url));
  });
}

/**
 * Maps a bare specifier written in `referrer` (a project-relative path): the scopes that cover the
 * referrer, most specific first, then the top level. Null when the map does not mention it.
 */
export function resolveSpecifier(
  map: ImportMap,
  specifier: string,
  referrer: string,
): Resolution | null {
  if (specifier.length > MAX_SPECIFIER_LENGTH || isRelative(specifier)) return null;
  for (const entries of entriesFor(map, referrer)) {
    const target = targetIn(entries, specifier);
    if (target === null) continue;
    if (!isRelative(target)) return { kind: "external", target };
    const path = joinProjectPath(map.directory, target);
    return path === null || target.startsWith("/") ? { kind: "outside" } : { kind: "path", path };
  }
  return null;
}
