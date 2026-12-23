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

/** The first path an `exports` value gives under the conditions that lead to sources. */
function condition(value: unknown, depth = 0): string | null {
  if (typeof value === "string") return value;
  if (depth >= MAX_CONDITION_DEPTH) return null;
  if (Array.isArray(value)) return condition(value[0], depth + 1);
  const map = members(value);
  if (map === null) return null;
  for (const key of CONDITIONS) {
    const found = condition(map.get(key), depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/** What `exports` says of a subpath, "." being the package itself. */
function exported(exports: unknown, subpath: string): string | null {
  const map = members(exports);
  const keyed = map !== null && [...map.keys()].some((key) => key.startsWith("."));
  if (!keyed) return subpath === "." ? condition(exports) : null;
  if (map.has(subpath)) return condition(map.get(subpath));
  for (const [key, value] of map) {
    const [prefix = "", suffix] = key.split("*");
    if (suffix === undefined || !subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    const middle = subpath.slice(prefix.length, subpath.length - suffix.length);
    return condition(value)?.replaceAll("*", () => middle) ?? null;
  }
  return null;
}

function inPackage(
  project: ResolveProject,
  directory: string,
  entry: PackageEntry,
  subpath: string,
): string | null {
  const root = subpath === "";
  const written = [
    exported(entry.exports, root ? "." : `./${subpath}`),
    ...(root ? [entry.main, "./src/index", "./index"] : [`./${subpath}`, `./src/${subpath}`]),
  ];
  for (const target of written) {
    const found = target === null ? null : fileAt(project, joinProjectPath(directory, target));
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
      const path = joinProjectPath(
        aliases.pathsBase,
        target.replace("*", () => middle),
      );
      const found = fileAt(project, path);
      if (found !== null) return found;
    }
  }
  if (aliases.baseUrl === null) return null;
  return fileAt(project, joinProjectPath(aliases.baseUrl, specifier));
}

export function createResolver(project: ResolveProject): Resolve {
  const workspaces = new Map<string, [string, PackageEntry]>();
  for (const [directory, entry] of project.packages) {
    if (entry.name !== null && !workspaces.has(entry.name)) {
      workspaces.set(entry.name, [directory, entry]);
    }
  }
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
    const aliased = byAlias(project, from, specifier);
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
