import { parse as parseToml } from "smol-toml";
import { InputFormatError } from "../model/errors.ts";
import { globMatches } from "../engine/match.ts";
import { parseYaml } from "../engine/yaml.ts";
import { isPackageName, isPlainRange, parsePackageSpecifier } from "./import-maps.ts";
import {
  baseName,
  blankComments,
  directoryOf,
  members,
  parsed,
  pathWithin,
  readJson,
  refused,
  stringEnd,
  TOO_LARGE,
  tooLarge,
  type Parsed,
} from "./input.ts";

export const MAX_WORKSPACE_PATTERNS = 200;
export const MAX_PATTERN_SEGMENTS = 32;
export const MAX_UNITS = 5000;
export const MAX_GLOB_STEPS = 5_000_000;

export const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;
export type DependencyField = (typeof DEPENDENCY_FIELDS)[number];

export interface SdkDependency {
  /** The package that is installed: the target of an `npm:` alias. */
  name: string;
  /** The key it is declared under. */
  declaredAs: string;
  field: DependencyField;
  source: "registry" | "alias" | "workspace" | "file" | "git" | "url" | "other";
  /** Null unless it is a plain version range: a path or URL can hold a host or a token. */
  range: string | null;
}

export interface PackageManifest {
  name: string | null;
  dependencies: SdkDependency[];
  /** Null when the manifest declares no workspaces. */
  workspaces: string[] | null;
  /** Where a listed package is named other than by a dependency on it that was read. */
  mentions?: Mention[];
}

/**
 * A listed package named where a dependency is declared or pinned: a `pin` names it by a key or an
 * array item, an `alias` by the value of another key.
 */
export interface Mention {
  name: string;
  kind: "pin" | "alias";
}

const NOT_TEXT = "it is not UTF-8 text";

/** UTF-16 or binary content, in which no name would be found. */
const notText = (text: string): boolean => text.includes("\0") || text.startsWith("\uFFFD\uFFFD");

// The members of a package.json that can declare or pin a dependency; the rest only describe.
const DECLARING_FIELDS = [
  "overrides",
  "resolutions",
  "bundleDependencies",
  "bundledDependencies",
  "pnpm",
  "workspaces",
  "catalog",
  "catalogs",
];

/** A member or array item still to be searched; `readAs` is the package it was read as. */
type Entry = [key: string | null, value: unknown, readAs?: string | undefined];

/** Each listed package that the entries name, once for each kind. */
function mentionsIn(pending: Entry[], listed: readonly string[]): Mention[] {
  const found = new Map<string, Mention>();
  const add = (name: string, kind: Mention["kind"]): void => {
    found.set(`${kind} ${name}`, { name, kind });
  };
  const namedBy = (text: string): string[] => {
    const hay = searchable(lower(text));
    return listed.filter((name) => names(hay, name));
  };
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const [key, value, readAs] = entry;
    const keyed = key === null ? [] : namedBy(key);
    for (const name of keyed) add(name, "pin");
    if (typeof value === "string") {
      // npm's `$name` is the version of the direct dependency `name`: nothing else is installed.
      const kind = key === null || value.startsWith("$") ? "pin" : "alias";
      for (const name of namedBy(value)) {
        if (name !== readAs && !keyed.includes(name)) add(name, kind);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) pending.push([null, item]);
    } else {
      for (const [inner, item] of members(value) ?? []) pending.push([inner, item]);
    }
  }
  return [...found.values()];
}

type Declared = Pick<SdkDependency, "name" | "source" | "range">;

const plain = (range: string): string | null => (isPlainRange(range) ? range : null);

function declared(key: string, value: string): Declared {
  if (value.startsWith("npm:")) {
    const target = parsePackageSpecifier(value);
    // `npm:^1.0.0` names no package: it is the key's own package.
    if (target !== null && isPackageName(target.name) && !/^[\d^~<>=*]/.test(target.name)) {
      return { name: target.name, source: "alias", range: target.version };
    }
    return { name: key, source: "registry", range: plain(value.slice(4)) };
  }
  const own = (source: SdkDependency["source"], range: string | null = null): Declared => ({
    name: key,
    source,
    range,
  });
  if (value.startsWith("workspace:")) return own("workspace", plain(value.slice(10)));
  if (/^(?:file|link|portal):/.test(value) || /^(?:\.{1,2}|~)?\//.test(value)) return own("file");
  if (/^(?:git(?:\+[a-z]+)?|github|gitlab|bitbucket):/.test(value)) return own("git");
  if (/^[a-z]+:\/\//.test(value)) return own("url");
  if (value === "" || isPlainRange(value)) return own("registry", value);
  return own(/^[\w.-]+\/[\w.-]+(?:#|$)/.test(value) ? "git" : "other");
}

function patternList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string");
}

/** Reads a `package.json`, keeping only the dependencies on the packages in `sdkPackages`. */
export function parsePackageJson(
  text: string,
  path: string,
  sdkPackages: readonly string[],
): Parsed<PackageManifest> {
  if (baseName(path) !== "package.json") return refused("it is not a package.json");
  if (notText(text)) return refused(NOT_TEXT);
  const document = readJson(text);
  if (!document.ok) return document;
  const root = members(document.value);
  if (root === null) return refused("it is not an object");
  const wanted = new Set(sdkPackages);
  const dependencies: SdkDependency[] = [];
  const searched: Entry[] = [];
  for (const field of DEPENDENCY_FIELDS) {
    const entries = members(root.get(field));
    if (entries === null) searched.push([field, root.get(field)]);
    for (const [key, value] of entries ?? []) {
      let readAs: string | undefined;
      if (typeof value === "string" && isPackageName(key)) {
        const found = declared(key, value);
        if (wanted.has(found.name)) {
          dependencies.push({ ...found, declaredAs: key, field });
          readAs = found.name;
        }
      }
      searched.push([key, value, readAs]);
    }
  }
  for (const field of DECLARING_FIELDS) searched.push([field, root.get(field)]);
  const name = root.get("name");
  const workspaces = root.get("workspaces");
  const mentions = mentionsIn(searched, sdkPackages);
  return parsed({
    ...(mentions.length > 0 ? { mentions } : {}),
    name: typeof name === "string" && isPackageName(name) ? name : null,
    dependencies,
    workspaces: patternList(workspaces) ?? patternList(members(workspaces)?.get("packages")),
  });
}

export interface PnpmWorkspace {
  /** Its `packages` patterns; an empty list when it has none. */
  packages: string[];
  mentions: Mention[];
}

export function parsePnpmWorkspace(
  text: string,
  path: string,
  sdkPackages: readonly string[],
): Parsed<PnpmWorkspace> {
  if (notText(text)) return refused(NOT_TEXT);
  let document: unknown;
  try {
    document = parseYaml(text, path);
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    return refused("it is not YAML that can be read");
  }
  if (document === null) return parsed({ packages: [], mentions: [] });
  const root = members(document);
  if (root === null) return refused("it is not a mapping");
  const patterns = root.has("packages") ? patternList(root.get("packages")) : [];
  if (patterns === null) return refused("its packages entry is not a list");
  // Every member but the patterns, so that a setting nobody listed here cannot name one unseen.
  const searched: Entry[] = [...root].filter(([key]) => key !== "packages");
  return parsed({ packages: patterns, mentions: mentionsIn(searched, sdkPackages) });
}

export interface Unit {
  /** Project-relative; "" is the project root. */
  directory: string;
  name: string | null;
  dependencies: (SdkDependency & { lockedVersion: string | null })[];
  /** The directory of the workspace it belongs to, which may be its own; null when none. */
  workspaceRoot: string | null;
}

export interface Units {
  units: Unit[];
  /** Patterns that use more than whole segments, `*`, `**` and a leading `!`; none was applied. */
  unsupportedPatterns: number;
  /** False when a cap was reached, so a unit or a membership may be missing. */
  complete: boolean;
}

export interface UnitSources {
  manifests: readonly { path: string; manifest: PackageManifest }[];
  pnpmWorkspaces: readonly { path: string; packages: readonly string[] }[];
  /** The locked versions of a unit, keyed by the name each dependency is declared under. */
  lockedVersions?: (
    directory: string,
    workspaceRoot: string | null,
    dependencies: readonly SdkDependency[],
  ) => ReadonlyMap<string, string> | Promise<ReadonlyMap<string, string>>;
  /** The lockfile of a unit. `lockedVersions` is asked for the units of one lockfile in a row. */
  lockfileOf?: (directory: string, workspaceRoot: string | null) => string | undefined;
}

interface Pattern {
  negated: boolean;
  segments: string[];
}

// Segment by segment with a table, so that many `**` cannot make it backtrack.
function segmentsMatch(pattern: readonly string[], path: readonly string[]): boolean {
  let reached = new Array<boolean>(path.length + 1).fill(false);
  reached[0] = true;
  for (const segment of pattern) {
    const next = new Array<boolean>(path.length + 1).fill(false);
    for (let i = 0; i <= path.length; i++) {
      if (segment === "**") next[i] = reached[i] === true || (i > 0 && next[i - 1] === true);
      else if (i > 0) {
        next[i] = reached[i - 1] === true && (segment === "*" || segment === path[i - 1]);
      }
    }
    reached = next;
  }
  return reached[path.length] === true;
}

function compile(pattern: string): Pattern | null {
  const negated = pattern.startsWith("!");
  const segments = pattern
    .slice(negated ? 1 : 0)
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  const supported =
    segments.length <= MAX_PATTERN_SEGMENTS &&
    segments.every(
      (segment) =>
        segment === "*" || segment === "**" || (segment !== ".." && !/[*?{}[\]()]/.test(segment)),
    );
  return supported ? { negated, segments } : null;
}

/** One unit for each `package.json`, with the nearest workspace whose patterns include it. */
export async function groupUnits(sources: UnitSources): Promise<Units> {
  let unsupportedPatterns = 0;
  let complete = sources.manifests.length <= MAX_UNITS;
  const roots = new Map<string, Pattern[]>();
  const addRoot = (directory: string, patterns: readonly string[]): void => {
    const compiled = roots.get(directory) ?? [];
    if (patterns.length > MAX_WORKSPACE_PATTERNS) complete = false;
    for (const text of patterns.slice(0, MAX_WORKSPACE_PATTERNS)) {
      const pattern = compile(text);
      if (pattern === null) unsupportedPatterns++;
      else compiled.push(pattern);
    }
    roots.set(directory, compiled);
  };
  for (const { path, manifest } of sources.manifests) {
    if (manifest.workspaces !== null) addRoot(directoryOf(path), manifest.workspaces);
  }
  for (const { path, packages } of sources.pnpmWorkspaces) addRoot(directoryOf(path), packages);

  let steps = 0;
  const includes = (patterns: readonly Pattern[], relative: string): boolean => {
    const path = relative.split("/");
    let included = false;
    for (const pattern of patterns) {
      steps += (pattern.segments.length + 1) * (path.length + 1);
      if (steps > MAX_GLOB_STEPS) {
        complete = false;
        return false;
      }
      if (!segmentsMatch(pattern.segments, path)) continue;
      if (pattern.negated) return false;
      included = true;
    }
    return included;
  };
  const rootOf = (directory: string): string | null => {
    if (roots.has(directory)) return directory;
    for (let above = directory; above !== "";) {
      above = directoryOf(above);
      const patterns = roots.get(above);
      const relative = pathWithin(above, directory);
      if (patterns !== undefined && relative !== null && includes(patterns, relative)) return above;
    }
    return null;
  };

  const members = sources.manifests.slice(0, MAX_UNITS).map(({ path, manifest }) => {
    const directory = directoryOf(path);
    return { directory, manifest, workspaceRoot: rootOf(directory) };
  });
  // A group stands where its first unit does, so lockfiles are first read in the units' order.
  const groups = new Map<string, typeof members>();
  for (const member of members) {
    const { directory, manifest, workspaceRoot } = member;
    if (manifest.dependencies.length === 0) continue;
    const key = sources.lockfileOf?.(directory, workspaceRoot) ?? directory;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [member]);
    else group.push(member);
  }
  const locked = new Map<(typeof members)[number], ReadonlyMap<string, string> | undefined>();
  for (const member of [...groups.values()].flat()) {
    const { directory, manifest, workspaceRoot } = member;
    const versions = await sources.lockedVersions?.(
      directory,
      workspaceRoot,
      manifest.dependencies,
    );
    locked.set(member, versions);
  }
  const units: Unit[] = members.map((member) => ({
    directory: member.directory,
    name: member.manifest.name,
    dependencies: member.manifest.dependencies.map((dependency) => ({
      ...dependency,
      lockedVersion: locked.get(member)?.get(dependency.declaredAs) ?? null,
    })),
    workspaceRoot: member.workspaceRoot,
  }));
  return { units, unsupportedPatterns, complete };
}

/** A language without code analysis, as data: its manifests' name patterns and its SDK packages. */
export interface SdkLanguage {
  language: string;
  manifests: readonly string[];
  packages: readonly string[];
}

export interface LanguageMatch {
  language: string;
  /** False when the file's form has no reader, so nothing is known about its packages. */
  read: boolean;
  /** The listed packages that the file declares, as listed. */
  packages: string[];
  /** Set when a listed package is named in the file and no declaration of one was read. */
  mentioned?: true;
}

/** Whether a name the manifest declares is the listed package. */
type Declares = (listed: string) => boolean;

const exactly = (names: ReadonlySet<string>, normalise: (name: string) => string): Declares => {
  return (listed) => names.has(normalise(listed));
};

const lower = (name: string): string => name.toLowerCase();
const pythonName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");
const REQUIREMENT = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?=$|[[<>=!~;@(,])/;

function addRequirement(names: Set<string>, requirement: string): void {
  const name = REQUIREMENT.exec(requirement)?.[1];
  if (name !== undefined) names.add(pythonName(name));
}

function withoutHashComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    const char = line.charAt(i);
    if (char === '"' || char === "'") i = stringEnd(line, i) - 1;
    else if (char === "#" && (i === 0 || /\s/.test(line.charAt(i - 1)))) return line.slice(0, i);
  }
  return line;
}

/** The content of each quoted string of `code`, with the index of its opening quote. */
function quoted(code: string): { value: string; at: number }[] {
  const strings: { value: string; at: number }[] = [];
  for (let i = 0; i < code.length; i++) {
    const char = code.charAt(i);
    if (char !== '"' && char !== "'") continue;
    const end = stringEnd(code, i);
    strings.push({ value: code.slice(i + 1, end - 1), at: i });
    i = end - 1;
  }
  return strings;
}

function requirementLines(text: string): Declares {
  const names = new Set<string>();
  for (const line of text.split("\n")) addRequirement(names, withoutHashComment(line).trimEnd());
  return exactly(names, pythonName);
}

// A dependency's path in a TOML file is far shorter; over this the file is not checked.
const MAX_TOML_SEGMENTS = 32;
/** Ends in a name under which Poetry and Pipenv write packages as keys. */
const KEYED_TABLE = /(?:^|[.-])(?:dependencies|packages)$/;
/** A table whose keys each hold a list of requirements. */
const LIST_TABLE = /(?:optional-dependencies|dependency-groups)$/;
const LIST_KEY = /(?:^|-)dependencies$/;

/** Every string of a value, however deep it stands. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}

/**
 * Takes the names that the tables of a path declare: the keys of a table of dependencies, and the
 * requirements of a list. False when a path is over the cap.
 */
function tomlTable(names: Set<string>, value: unknown, path: readonly string[]): boolean {
  if (typeof value !== "object" || value === null || value instanceof Date) return true;
  // An array of tables stands at the path of its name.
  if (Array.isArray(value)) return value.every((one) => tomlTable(names, one, path));
  const table = path.at(-1) ?? "";
  const keyed = KEYED_TABLE.test(table) && table !== "optional-dependencies";
  return Object.entries(value).every(([key, one]) => {
    if (path.length >= MAX_TOML_SEGMENTS) return false;
    // Poetry and Pipenv name the package as the key.
    if (keyed) names.add(pythonName(key));
    if (Array.isArray(one) && (LIST_KEY.test(key) || LIST_TABLE.test(table))) {
      for (const requirement of strings(one)) addRequirement(names, requirement);
    }
    return tomlTable(names, one, [...path, key]);
  });
}

/** Null for a file that is not TOML or nests too deep. */
function pythonToml(text: string): Declares | null {
  const names = new Set<string>();
  try {
    const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
    // An integer over 2^53 is no reason to lose the file.
    const document = parseToml(body, { integersAsBigInt: "asNeeded" });
    if (!tomlTable(names, document, [])) return null;
  } catch {
    // The parser's message quotes the file (R9).
    return null;
  }
  return exactly(names, pythonName);
}

// Coordinates are `group:artifact[:version]`, or the group and artifact given apart on one line.
function jvm(code: string): Declares {
  const names = new Set<string>();
  const add = (group: string, artifact: string): void => {
    names.add(`${group}:${artifact}`).add(group).add(artifact);
  };
  for (const line of code.split("\n")) {
    for (const { value } of quoted(line)) {
      const [group, artifact] = value.split(":");
      if (group !== undefined && artifact !== undefined) add(group, artifact);
    }
    const group = /\bgroup\s*[:=]\s*["']([^"']+)["']/.exec(line)?.[1];
    const artifact = /\bname\s*[:=]\s*["']([^"']+)["']/.exec(line)?.[1];
    if (group !== undefined && artifact !== undefined) add(group, artifact);
  }
  // The group and artifact given apart over several lines.
  const apart = /\bgroup\s*[:=]\s*["']([^"'\n]+)["']\s*,\s*name\s*[:=]\s*["']([^"'\n]+)["']/g;
  for (const [, group, artifact] of code.matchAll(apart)) add(group ?? "", artifact ?? "");
  return exactly(names, (name) => name);
}

// A package is a repository, `host/owner/repo`, however its URL is written. Any user information is
// dropped here, and no spelling of a URL leaves this module.
function repositoryIdentity(url: string): string {
  const scheme = /^(?:https?|ssh):\/\//i.exec(url)?.[0];
  let rest = url.slice(scheme?.length ?? 0);
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const at = authority.lastIndexOf("@");
  if (at !== -1) {
    rest = rest.slice(at + 1);
    // `user@host:owner/repo`, the form without a scheme.
    if (scheme === undefined) rest = rest.replace(":", "/");
  }
  let end = rest.length;
  while (rest.charAt(end - 1) === "/") end--;
  rest = lower(rest.slice(0, end));
  return rest.endsWith(".git") ? rest.slice(0, -4) : rest;
}

const repositories = (urls: readonly string[]): Declares =>
  exactly(new Set(urls.map(repositoryIdentity)), repositoryIdentity);

function swift(code: string): Declares {
  return repositories(
    quoted(code)
      .filter(({ at }) => /\burl\s*:\s*$/.test(code.slice(Math.max(0, at - 32), at)))
      .map(({ value }) => value),
  );
}

function nuget(text: string): Declares | null {
  const names = new Set<string>();
  for (let at = text.indexOf("<"); at !== -1; at = text.indexOf("<", at + 1)) {
    if (text.startsWith("<!--", at)) {
      const close = text.indexOf("-->", at + 4);
      if (close === -1) return null;
      at = close;
      continue;
    }
    let end = at + 1;
    while (end < text.length && text.charAt(end) !== ">" && text.charAt(end) !== "<") {
      const char = text.charAt(end);
      // XML has no escapes: a value ends at the next quote of its kind.
      const close = char === '"' || char === "'" ? text.indexOf(char, end + 1) : end;
      end = close === -1 ? text.length : close + 1;
    }
    const tag = text.slice(at + 1, end);
    if (lower(/^[A-Za-z]+/.exec(tag)?.[0] ?? "") === "packagereference") {
      for (const [, key, double, single] of tag.matchAll(
        /\s([A-Za-z]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
      )) {
        if (lower(key ?? "") === "include") names.add(lower(double ?? single ?? ""));
      }
    }
    at = end - 1;
  }
  return exactly(names, lower);
}

function pubspec(text: string, path: string): Declares | null {
  let root: Map<string, unknown> | null;
  try {
    root = members(parseYaml(text, path));
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    return null;
  }
  if (root === null) return null;
  const names = new Set<string>();
  for (const field of ["dependencies", "dev_dependencies", "dependency_overrides"]) {
    for (const name of members(root.get(field))?.keys() ?? []) names.add(name);
  }
  return exactly(names, (name) => name);
}

function reader(file: string, text: string, path: string): Declares | null {
  if (file.endsWith(".csproj")) return nuget(text);
  if (file === "Package.swift") {
    const code = blankComments(text);
    return code === null ? null : swift(code);
  }
  if (file === "build.gradle" || file === "build.gradle.kts") {
    const code = blankComments(text, "\"'");
    return code === null ? null : jvm(code);
  }
  if (file.endsWith(".versions.toml")) {
    return jvm(text.split("\n").map(withoutHashComment).join("\n"));
  }
  if (file === "pubspec.yaml") return pubspec(text, path);
  if (file === "Pipfile" || file === "pyproject.toml") return pythonToml(text);
  if (/^requirements.*\.txt$/.test(file)) return requirementLines(text);
  return null;
}

const WORD = /[a-z0-9_-]/;
const ALPHANUMERIC = /[a-z0-9]/;

const DIGIT = /[0-9]/;
const LETTER = /[a-z]/;

/** The text, in lower case, without the `.git` that may follow a repository's name. */
const searchable = (text: string): string => text.replace(/\.git(?![a-z0-9])/g, "");

/** Whether the searchable text holds the listed package's name as a whole token. */
function names(hay: string, listed: string): boolean {
  let needle = lower(listed);
  const parts = needle.split("/");
  // A repository, `host/owner/name`, is spelt in several ways; its owner and name are common to most.
  if (parts.length > 2) {
    const [owner = "", name = ""] = parts.slice(-2);
    needle = `${owner}/${name}`;
    // A registry's identity for it, or a local path to a copy of it.
    if (token(hay, `${owner}.${name}`) || localCopy(hay, name)) return true;
  }
  return token(hay, needle);
}

/**
 * Whether a version follows at `end`, after a `-` or `.`, as in the name of an archive. A letter right
 * after its first number makes it part of a longer name.
 */
function versionAt(hay: string, end: number): boolean {
  if (hay.charAt(end) !== "-" && hay.charAt(end) !== ".") return false;
  let at = hay.charAt(end + 1) === "v" ? end + 2 : end + 1;
  if (!DIGIT.test(hay.charAt(at))) return false;
  while (DIGIT.test(hay.charAt(at))) at++;
  return !LETTER.test(hay.charAt(at));
}

/** Whether a quoted string or a path ends in a copy of the repository, with or without a version. */
function localCopy(hay: string, name: string): boolean {
  for (let at = hay.indexOf(name); at !== -1; at = hay.indexOf(name, at + 1)) {
    const before = hay.charAt(at - 1);
    if (before !== '"' && before !== "/") continue;
    const end = at + name.length;
    if (hay.startsWith('"', end) || versionAt(hay, end)) return true;
    if (before === "/" && hay.startsWith('/"', end)) return true;
  }
  return false;
}

function token(hay: string, needle: string): boolean {
  // A dot joins two parts of a longer name, and ends a sentence otherwise.
  const joins = (near: number, far: number): boolean =>
    WORD.test(hay.charAt(near)) || (hay.charAt(near) === "." && ALPHANUMERIC.test(hay.charAt(far)));
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    if (!joins(at - 1, at - 2) && (versionAt(hay, end) || !joins(end, end + 1))) return true;
  }
  return false;
}

const character = (code: number, written: string): string =>
  code <= 0x10ffff ? String.fromCodePoint(code) : written;

const TOML_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2}))/g;
const GRADLE_ESCAPE = /\\u([0-9a-fA-F]{4})/g;

/** The text with the escapes that could hide a name in it decoded. */
function unescaped(file: string, text: string): string {
  if (file.endsWith(".csproj")) {
    return text.replace(/&#(x[0-9a-fA-F]+|[0-9]+);/g, (written, code: string) =>
      character(Number(code.startsWith("x") ? `0${code}` : code), written),
    );
  }
  const gradle = file === "build.gradle" || file === "build.gradle.kts";
  if (!gradle && !file.endsWith(".toml") && file !== "Pipfile") return text;
  return text.replace(gradle ? GRADLE_ESCAPE : TOML_ESCAPE, (written, ...groups: unknown[]) => {
    const digits = groups.find((group) => typeof group === "string") as string;
    return character(parseInt(digits, 16), written);
  });
}

/** The languages whose manifest patterns match the file's name, and what of theirs it declares. */
export function matchSdkManifest(
  text: string,
  path: string,
  languages: readonly SdkLanguage[],
): Parsed<LanguageMatch[]> {
  const file = baseName(path);
  const matching = languages.filter((entry) =>
    entry.manifests.some((pattern) => globMatches(pattern, file)),
  );
  if (matching.length === 0) return parsed([]);
  if (tooLarge(text)) return refused(TOO_LARGE);
  const declares = notText(text) ? null : reader(file, text, path);
  const content = searchable(lower(unescaped(file, text)));
  return parsed(
    matching.map(({ language, packages }): LanguageMatch => {
      if (declares === null) return { language, read: false, packages: [] };
      const declared = packages.filter(declares);
      const mentioned = declared.length === 0 && packages.some((name) => names(content, name));
      return { language, read: true, packages: declared, ...(mentioned ? { mentioned } : {}) };
    }),
  );
}
