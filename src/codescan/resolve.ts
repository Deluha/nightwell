// What a specifier names, as far as the files of the project tell: one of its source files or a
// package. Nothing is executed and no installed package is looked at.
import {
  isPackageName,
  parsePackageSpecifier,
  resolveSpecifier,
  type ImportMap,
} from "./import-maps.ts";
import { directoryOf, joinProjectPath, members, readJson } from "./input.ts";
import type { Aliases } from "./tsconfig.ts";
import { DEPENDENCY_FIELDS } from "./manifests.ts";

export type Module = { kind: "module"; path: string } | { kind: "package"; name: string } | null;
export type Resolve = (from: string, specifier: string) => Module;

/** What linking needs of one `package.json`. */
export interface PackageEntry {
  name: string | null;
  exports: unknown;
  main: string | null;
  /** The keys of its dependency fields. */
  declared: Set<string>;
}

export interface ResolveProject {
  /** The source files that can be imported. */
  files: ReadonlySet<string>;
  /** Keyed by the directory of the file that says so. */
  aliases: ReadonlyMap<string, Aliases>;
  importMaps: ReadonlyMap<string, ImportMap>;
  packages: ReadonlyMap<string, PackageEntry>;
  /** Told the manifest whose `exports` have more patterns than are read. */
  capped?: ((manifest: string) => void) | undefined;
}

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".d.ts"];
/** What a specifier written for the built file stands for in the sources. */
const SOURCES: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
const CONDITIONS = ["source", "import", "module", "default", "require", "node", "types"];
const MAX_CONDITION_DEPTH = 8;
/** Pattern keys of one `exports`; the less specific ones over that are not read. */
export const MAX_EXPORT_PATTERNS = 1_000;
/** The longest path a pattern of the project is filled to; no file is found under a longer one. */
const MAX_PATH_LENGTH = 4096;

/**
 * The names a framework lets a unit that declares it import its own files by, with the directories of
 * the unit each may stand for, the likelier first. A configuration that moves them is not read.
 */
const FRAMEWORK_ALIASES = [
  { declares: "@sveltejs/kit", alias: "$lib", directories: ["src/lib"] },
  { declares: "nuxt", alias: "~", directories: ["app", ""] },
  { declares: "nuxt", alias: "@", directories: ["app", ""] },
  { declares: "nuxt", alias: "~~", directories: [""] },
  { declares: "nuxt", alias: "@@", directories: [""] },
] as const;

export function readPackageEntry(text: string): PackageEntry | null {
  const document = readJson(text);
  const root = document.ok ? members(document.value) : null;
  if (root === null) return null;
  const declared = new Set<string>();
  for (const field of DEPENDENCY_FIELDS) {
    for (const key of members(root.get(field))?.keys() ?? []) declared.add(key);
  }
  const name = root.get("name");
  const main = root.get("main");
  return {
    name: typeof name === "string" && isPackageName(name) ? name : null,
    exports: root.get("exports"),
    main: typeof main === "string" ? main : null,
    declared,
  };
}

/** The value kept for the nearest directory at or above that of `path`. */
export function nearest<T>(map: ReadonlyMap<string, T>, path: string): T | undefined {
  for (let directory = directoryOf(path); ; directory = directoryOf(directory)) {
    const found = map.get(directory);
    if (found !== undefined || directory === "") return found;
  }
}

/** The package a bare specifier names; null for a path or a URL. */
export function packageNameOf(specifier: string): string | null {
  const registered = parsePackageSpecifier(specifier);
  if (registered !== null) return registered.name;
  if (/^[./]|^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) return null;
  const [first = "", second = ""] = specifier.split("/", 2);
  const name = first.startsWith("@") ? `${first}/${second}` : first;
  return isPackageName(name) ? name : null;
}

function fileAt({ files }: ResolveProject, base: string | null): string | null {
  if (base === null) return null;
  if (files.has(base)) return base;
  const written = /\.[cm]?jsx?$/.exec(base)?.[0];
  const stem = written === undefined ? base : base.slice(0, -written.length);
  const candidates = [
    ...(SOURCES[written ?? ""] ?? []).map((extension) => stem + extension),
    ...EXTENSIONS.map((extension) => base + extension),
    ...EXTENSIONS.map((extension) => (base === "" ? "" : `${base}/`) + `index${extension}`),
  ];
  return candidates.find((candidate) => files.has(candidate)) ?? null;
}

type Given = string | null | undefined;

/** What an `exports` value gives Node's `import`, its `require`, and either of the two. */
interface Gives {
  readonly import: Given;
  readonly require: Given;
  readonly either: Given;
}

/** The conditions Node takes of those listed: a null under any other does not end its search. */
const NODE_CONDITIONS: ReadonlySet<string> = new Set(["import", "require", "node", "default"]);

const same = (given: Given): Gives => ({ import: given, require: given, either: given });

/** Both loaders' results, and the path of either; null where one is excluded and neither has a path. */
function either(imported: Given, required: Given, path: string | undefined): Gives {
  const excluded = imported === null || required === null;
  return { import: imported, require: required, either: path ?? (excluded ? null : undefined) };
}

/** The first path in a list; else null where `excluded`, undefined where not. */
function pathOr(found: readonly Given[], excluded: boolean): Given {
  return found.find((given) => typeof given === "string") ?? (excluded ? null : undefined);
}

/**
 * The entries of an object that Node's `loader` comes to: in the object's order, up to the first null
 * under a condition it takes.
 */
function reached(
  entries: ReadonlyMap<string, Gives>,
  loader: "import" | "require",
): { readonly found: ReadonlyMap<string, Gives>; readonly excluded: boolean } {
  const other = loader === "import" ? "require" : "import";
  const found = new Map<string, Gives>();
  for (const [key, gives] of entries) {
    if (key === other) continue;
    found.set(key, gives);
    if (gives[loader] === null && NODE_CONDITIONS.has(key)) return { found, excluded: true };
  }
  return { found, excluded: false };
}

/**
 * What an `exports` value gives under the conditions that lead to sources: a path, null where it
 * excludes, undefined where it says nothing. It is not known whether a file is loaded by `import` or by
 * `require`, so a path of either counts. As in Node's PACKAGE_TARGET_RESOLVE, a condition or an item
 * that says nothing is passed over, a null condition ends the search of the loader that takes it, and a
 * null item of an array is passed over while another item gives a path (doc/api/esm.md of nodejs/node
 * v22.22.0, read 2026-12-24). Unlike Node: `source`, `module` and `types` are taken too, a null under
 * one of them is passed over, and among several paths the order of `CONDITIONS` decides, not the
 * object's.
 */
function condition(value: unknown, depth = 0): Gives {
  if (value === null || typeof value === "string") return same(value);
  if (depth >= MAX_CONDITION_DEPTH) return same(undefined);
  if (Array.isArray(value)) {
    const items = value.map((item) => condition(item, depth + 1));
    const first = (of: keyof Gives): Given =>
      pathOr(
        items.map((item) => item[of]),
        items.length === 0 || items.some((item) => item[of] === null),
      );
    const path = items.map((item) => item.either).find((given) => typeof given === "string");
    return either(first("import"), first("require"), path);
  }
  const map = members(value);
  if (map === null) return same(undefined);
  const entries = new Map<string, Gives>();
  for (const [key, item] of map) {
    if (CONDITIONS.includes(key)) entries.set(key, condition(item, depth + 1));
  }
  const imported = reached(entries, "import");
  const required = reached(entries, "require");
  const paths = CONDITIONS.map((key) => {
    const one = imported.found.get(key);
    const other = required.found.get(key);
    if (one !== undefined && other !== undefined) return one.either;
    return one?.import ?? other?.require;
  });
  const own = (side: typeof imported, loader: "import" | "require"): Given =>
    pathOr(
      CONDITIONS.map((key) => side.found.get(key)?.[loader]),
      side.excluded,
    );
  const path = paths.find((given) => typeof given === "string");
  return either(own(imported, "import"), own(required, "require"), path);
}

/** `target` with `middle` for each `*`; null where that would be longer than a path can be. */
function filled(target: string, middle: string): string | null {
  if (target.length > MAX_PATH_LENGTH) return null;
  const parts = target.split("*");
  const length = target.length + (parts.length - 1) * (middle.length - 1);
  return length > MAX_PATH_LENGTH ? null : parts.join(middle);
}

interface Pattern {
  /** What comes before the `*` and after it. */
  base: string;
  trailer: string;
  value: unknown;
}

/** One `exports` with its subpath keys, read once. */
interface Exports {
  /** What a key says: a target, null where it excludes, undefined where it gives no path. */
  exact: Map<string, string | null | undefined>;
  /** The most specific first. */
  patterns: (Omit<Pattern, "value"> & { target: string | null | undefined })[];
  capped: boolean;
}

const indexes = new WeakMap<PackageEntry, Exports>();

function indexOf(entry: PackageEntry): Exports {
  const before = indexes.get(entry);
  if (before !== undefined) return before;
  const map = members(entry.exports);
  const keyed = map !== null && [...map.keys()].some((key) => key.startsWith("."));
  const exact = new Map<string, string | null | undefined>();
  const patterns: Pattern[] = [];
  // Without subpath keys the whole value is what the package itself gives.
  // An `exports` that is itself null is none at all.
  if (!keyed) exact.set(".", condition(entry.exports ?? undefined).either);
  else {
    for (const [key, value] of map) {
      const [base = "", trailer, more] = key.split("*");
      if (trailer === undefined) exact.set(key, condition(value).either);
      else if (more === undefined) patterns.push({ base, trailer, value });
    }
  }
  // Node's PATTERN_KEY_COMPARE: the longer part before `*` first, then the longer key
  // (doc/api/esm.md of nodejs/node v22.22.0, read 2026-12-24).
  patterns.sort((a, b) => b.base.length - a.base.length || b.trailer.length - a.trailer.length);
  const index = {
    exact,
    patterns: patterns
      .slice(0, MAX_EXPORT_PATTERNS)
      .map(({ base, trailer, value }) => ({ base, trailer, target: condition(value).either })),
    capped: patterns.length > MAX_EXPORT_PATTERNS,
  };
  indexes.set(entry, index);
  return index;
}

/**
 * What `exports` says of a subpath, "." being the package itself: a target; null where it is excluded,
 * so that it names nothing; undefined where nothing is said, and the files of the package are looked
 * in, as a workspace that is not built needs.
 */
function exported(
  { capped }: Pick<ResolveProject, "capped">,
  directory: string,
  entry: PackageEntry,
  subpath: string,
): string | null | undefined {
  const index = indexOf(entry);
  if (index.capped) capped?.(joinProjectPath(directory, "package.json") ?? "package.json");
  if (index.exact.has(subpath)) return index.exact.get(subpath);
  const match = index.patterns.find(
    ({ base, trailer }) =>
      subpath.startsWith(base) &&
      // `*` stands for one character or more.
      subpath.length > base.length + trailer.length &&
      subpath.endsWith(trailer),
  );
  if (match === undefined) return undefined;
  const { base, trailer, target } = match;
  if (typeof target !== "string") return target;
  return filled(target, subpath.slice(base.length, subpath.length - trailer.length)) ?? undefined;
}

function inPackage(
  project: ResolveProject,
  directory: string,
  entry: PackageEntry,
  subpath: string,
): string | null {
  const root = subpath === "";
  const target = exported(project, directory, entry, root ? "." : `./${subpath}`);
  if (target === null) return null;
  const written = [
    target,
    ...(root ? [entry.main, "./src/index", "./index"] : [`./${subpath}`, `./src/${subpath}`]),
  ];
  for (const target of written) {
    const found =
      typeof target === "string" ? fileAt(project, joinProjectPath(directory, target)) : null;
    if (found !== null) return found;
  }
  return null;
}

function byAlias(project: ResolveProject, from: string, specifier: string): string | null {
  const aliases = nearest(project.aliases, from);
  if (aliases === undefined) return null;
  const match = aliases.paths.find(({ prefix, suffix }) =>
    suffix === null
      ? specifier === prefix
      : specifier.length >= prefix.length + suffix.length &&
        specifier.startsWith(prefix) &&
        specifier.endsWith(suffix),
  );
  if (match) {
    const { prefix, suffix } = match;
    const middle =
      suffix === null ? "" : specifier.slice(prefix.length, -suffix.length || undefined);
    for (const target of match.targets) {
      const written = filled(target, middle);
      const found =
        written === null ? null : fileAt(project, joinProjectPath(aliases.pathsBase, written));
      if (found !== null) return found;
    }
  }
  if (aliases.baseUrl === null) return null;
  return fileAt(project, joinProjectPath(aliases.baseUrl, specifier));
}

/** A framework alias, against the directory of the nearest manifest. */
function byFramework(project: ResolveProject, from: string, specifier: string): string | null {
  const slash = specifier.indexOf("/");
  const alias = slash === -1 ? specifier : specifier.slice(0, slash);
  const rest = slash === -1 ? "" : specifier.slice(slash + 1);
  const named = FRAMEWORK_ALIASES.find((one) => one.alias === alias);
  if (named === undefined) return null;
  let unit = directoryOf(from);
  while (!project.packages.has(unit) && unit !== "") unit = directoryOf(unit);
  if (project.packages.get(unit)?.declared.has(named.declares) !== true) return null;
  for (const directory of named.directories) {
    const path = joinProjectPath(unit, [directory, rest].filter((part) => part !== "").join("/"));
    const found = fileAt(project, path);
    if (found !== null) return found;
  }
  return null;
}

/** The project's own packages by name: the directory and the manifest of each. */
function workspacesOf(packages: ResolveProject["packages"]): Map<string, [string, PackageEntry]> {
  const workspaces = new Map<string, [string, PackageEntry]>();
  for (const [directory, entry] of packages) {
    if (entry.name !== null && !workspaces.has(entry.name)) {
      workspaces.set(entry.name, [directory, entry]);
    }
  }
  return workspaces;
}

/**
 * The configuration file that an `extends` of a package name stands for, where the package is one of
 * the project's own: what its `exports` or its path says, else its `tsconfig.json`.
 */
export function packageConfigLocator(
  packages: ResolveProject["packages"],
  capped?: ResolveProject["capped"],
): (specifier: string) => string | null {
  const workspaces = workspacesOf(packages);
  return (specifier) => {
    const name = packageNameOf(specifier);
    const workspace = name === null ? undefined : workspaces.get(name);
    if (name === null || workspace === undefined) return null;
    const [directory, entry] = workspace;
    const subpath = specifier.slice(name.length + 1);
    const key = subpath === "" ? "." : `./${subpath}`;
    const target = exported({ capped }, directory, entry, key);
    if (target === null) return null;
    return joinProjectPath(directory, target ?? (subpath === "" ? "tsconfig.json" : subpath));
  };
}

export function createResolver(project: ResolveProject): Resolve {
  const workspaces = workspacesOf(project.packages);
  const module = (path: string | null): Module => (path === null ? null : { kind: "module", path });
  const named = (specifier: string): Module => {
    const name = packageNameOf(specifier);
    return name === null ? null : { kind: "package", name };
  };
  const bare = (from: string, specifier: string): Module => {
    if (parsePackageSpecifier(specifier) !== null) return named(specifier);
    const map = nearest(project.importMaps, from);
    const mapped = map ? resolveSpecifier(map, specifier, from) : null;
    if (mapped !== null) {
      if (mapped.kind === "path") return module(fileAt(project, mapped.path));
      return mapped.kind === "external" ? named(mapped.target) : null;
    }
    // What the project's configuration says comes before what a framework would.
    const aliased = byAlias(project, from, specifier) ?? byFramework(project, from, specifier);
    if (aliased !== null) return module(aliased);
    const name = packageNameOf(specifier);
    const workspace = name === null ? undefined : workspaces.get(name);
    if (name === null || workspace === undefined) return named(specifier);
    const [directory, entry] = workspace;
    return module(inPackage(project, directory, entry, specifier.slice(name.length + 1)));
  };
  const found = new Map<string, Module>();
  return (from, specifier) => {
    const key = JSON.stringify([from, specifier]);
    let result = found.get(key);
    if (result === undefined) {
      result = /^\.\.?(?:\/|$)/.test(specifier)
        ? module(fileAt(project, joinProjectPath(directoryOf(from), specifier)))
        : bare(from, specifier);
      found.set(key, result);
    }
    return result;
  };
}
