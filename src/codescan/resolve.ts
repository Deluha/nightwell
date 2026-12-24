// What a specifier names, as far as the files of the project tell: one of its source files or a
// package. Nothing is executed and no installed package is looked at.
import {
  isPackageName,
  parsePackageSpecifier,
  resolveSpecifier,
  type ImportMap,
} from "./import-maps.ts";
import type { CodePack } from "../model/rule.ts";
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
  /** Where an `https` URL names a package; no other URL names one. */
  moduleUrls?: CodePack["module_urls"] | undefined;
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
const CONDITIONS = [
  "source",
  "import",
  "module",
  "default",
  "require",
  "node",
  "module-sync",
  "node-addons",
  "types",
];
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

/**
 * Where a framework takes the functions from that a unit calls without importing them: the files that
 * are directly in one of these directories of the unit. The files under `outside` get none of them.
 * Nuxt: `server/` has its own utilities only (2.directory-structure/1.app/1.utils.md of the npm
 * package @nuxt/docs 4.7.1, read 2026-12-24).
 */
const FRAMEWORK_AUTO_IMPORTS = [
  { declares: "nuxt", directories: ["app/composables", "composables"], outside: "server" },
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

/**
 * The package that a module URL names under one of the hosts, read as an `npm:` specifier is; its
 * query is no part of the name. Null for any other text.
 */
function urlPackageName(moduleUrls: CodePack["module_urls"], specifier: string): string | null {
  for (const { host, path } of moduleUrls) {
    const prefix = `https://${host}${path}`;
    if (!specifier.startsWith(prefix)) continue;
    const [rest = ""] = specifier.slice(prefix.length).split(/[?#]/, 1);
    // A build prefix such as `v135/` is no package.
    return rest.startsWith("/") || /^v\d+\//.test(rest)
      ? null
      : (parsePackageSpecifier(`npm:${rest}`)?.name ?? null);
  }
  return null;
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
type Loader = "import" | "require";

/** Taken for the sources though Node does not know them: a null under one is passed over. */
const UNKNOWN_TO_NODE: ReadonlySet<string> = new Set(["source", "module", "types"]);

const isTarget = (given: Given): given is string => given?.startsWith("./") === true;

/** The first `./` path of a list, else the first string; else null where one is null. */
function choice(given: readonly Given[]): Given {
  const path = given.find(isTarget) ?? given.find((one) => typeof one === "string");
  return path ?? (given.includes(null) ? null : undefined);
}

/**
 * What an `exports` value gives Node's `loader` under the conditions that lead to sources: a path, null
 * where it excludes, undefined where it says nothing. As in Node's PACKAGE_TARGET_RESOLVE, a condition
 * or an item that says nothing is passed over, a null condition ends the search, and a null item or a
 * string item not starting `./` is passed over while another item gives a path; the conditions Node
 * takes are those of its packages document (doc/api/esm.md and doc/api/packages.md of nodejs/node
 * v22.22.0, read 2026-12-24). Unlike Node: `source`, `module` and `types` are taken too, a null under
 * one of them is passed over, a string not starting `./` outside an array counts as a path, after any
 * `./` path, and among several `./` paths the order of `CONDITIONS` decides, not the object's. The
 * condition `without` is left out.
 */
function under(value: unknown, loader: Loader, without: string | null, depth = 0): Given {
  if (value === null || typeof value === "string") return value;
  if (depth >= MAX_CONDITION_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const items = value.map((item) => under(item, loader, without, depth + 1));
    // With no target, a null or another string excludes, as Node's error for one does.
    const excluded = items.length === 0 || items.some((item) => item !== undefined);
    return items.find(isTarget) ?? (excluded ? null : undefined);
  }
  const other: Loader = loader === "import" ? "require" : "import";
  const found = new Map<string, Given>();
  for (const [key, item] of members(value) ?? []) {
    if (key === other || key === without || !CONDITIONS.includes(key)) continue;
    const given = under(item, loader, without, depth + 1);
    if (given === null && UNKNOWN_TO_NODE.has(key)) continue;
    found.set(key, given);
    if (given === null) break;
  }
  return choice(CONDITIONS.map((key) => found.get(key)));
}

/**
 * What an `exports` value gives a file, of which it is not known whether it is loaded by `import` or by
 * `require`: a path of either counts, a `./` path before another string, then `import`'s before
 * `require`'s. The condition `types` is taken only where the others give no path, since a declaration
 * that is not built must not hide a source.
 */
function condition(value: unknown): Given {
  const either = (without: string | null): Given =>
    choice([under(value, "import", without), under(value, "require", without)]);
  return either("types") ?? either(null);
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
  if (!keyed) exact.set(".", condition(entry.exports ?? undefined));
  else {
    for (const [key, value] of map) {
      const [base = "", trailer, more] = key.split("*");
      if (trailer === undefined) exact.set(key, condition(value));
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
      .map(({ base, trailer, value }) => ({ base, trailer, target: condition(value) })),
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

/** The directory of the nearest manifest, else the root. */
function unitOf({ packages }: ResolveProject, from: string): string {
  let unit = directoryOf(from);
  while (!packages.has(unit) && unit !== "") unit = directoryOf(unit);
  return unit;
}

/**
 * The files whose exports a file may call without importing them. The files of one unit are answered
 * with one and the same list.
 */
export function createAutoImports(project: ResolveProject): (from: string) => readonly string[] {
  let directories: Map<string, string[]> | undefined;
  const filesIn = (directory: string): string[] => {
    if (directories === undefined) {
      directories = new Map();
      for (const file of project.files) {
        const found = directories.get(directoryOf(file));
        if (found) found.push(file);
        else directories.set(directoryOf(file), [file]);
      }
    }
    return directories.get(directory) ?? [];
  };
  const units = new Map<string, readonly string[]>();
  const none: readonly string[] = [];
  return (from) => {
    const unit = unitOf(project, from);
    const declared = project.packages.get(unit)?.declared;
    const given = FRAMEWORK_AUTO_IMPORTS.filter((one) => declared?.has(one.declares) === true);
    const outside = given.some((one) =>
      from.startsWith(`${joinProjectPath(unit, one.outside) ?? one.outside}/`),
    );
    if (outside) return none;
    let found = units.get(unit);
    if (found === undefined) {
      found = given.flatMap((one) =>
        one.directories.flatMap((directory) => filesIn(joinProjectPath(unit, directory) ?? unit)),
      );
      units.set(unit, found);
    }
    return found;
  };
}

/** A framework alias, against the directory of the nearest manifest. */
function byFramework(project: ResolveProject, from: string, specifier: string): string | null {
  const slash = specifier.indexOf("/");
  const alias = slash === -1 ? specifier : specifier.slice(0, slash);
  const rest = slash === -1 ? "" : specifier.slice(slash + 1);
  const named = FRAMEWORK_ALIASES.find((one) => one.alias === alias);
  if (named === undefined) return null;
  const unit = unitOf(project, from);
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
    const name = packageNameOf(specifier) ?? urlPackageName(project.moduleUrls ?? [], specifier);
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
