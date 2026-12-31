// The code scan of one directory: what is read of it, and what was skipped or missed. Everything it
// returns is project text that a reader accepted as plain, a count or fixed wording (R9).
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { globMatches } from "../engine/match.ts";
import { mayBeShown } from "../engine/shown.ts";
import { compareText } from "../model/canonical.ts";
import type { CoverageStatus, InputStatus, SkipReason } from "../model/enumerations.ts";
import { IGNORE_SOURCES } from "../model/enumerations.ts";
import { RuntimeError } from "../model/errors.ts";
import type { CodeReport, CodeUnit } from "../model/report.ts";
import type { CodePack } from "../model/rule.ts";
import type { CoverageEntry } from "../model/snapshot.ts";
import { isRegistryName, mayNameWhole, parseImportMap, type ImportMap } from "./import-maps.ts";
import { baseName, directoryOf, type Parsed } from "./input.ts";
import { openLockfile, type LockedDependency, type Lockfile } from "./lockfiles.ts";
import {
  groupUnits,
  matchSdkManifest,
  parsePackageJson,
  parsePnpmWorkspace,
  type Mention,
  type UnitSources,
  type Units,
} from "./manifests.ts";
import { ENVIRONMENT_FILE, environmentNames } from "./env-files.ts";
import { isConfigFile, readProjectConfig, type ProjectConfig } from "./project-config.ts";
import {
  sizeOf,
  MAX_TEXT_LENGTH,
  NO_PATTERNS,
  type DeclaredType,
  type Size,
  type Directive,
  type EnvironmentRead,
  type FileFacts,
  type Literal,
  type LiteralPatterns,
} from "./facts.ts";
import { createParser, type Parser, type Source } from "./parse.ts";
import {
  createAutoImports,
  createResolver,
  nearest,
  packageConfigLocator,
  readPackageEntry,
  type PackageEntry,
  type ResolveProject,
} from "./resolve.ts";
import { readScriptBlocks, type Position, type ScriptLanguage } from "./script-blocks.ts";
import {
  MAX_PROJECT_MEMBERS,
  MAX_PROJECT_NODES,
  overEntries,
  overMembers,
  trackClients,
  type FactoryCall,
  type SdkCall,
  type SourceFile,
} from "./track.ts";
import {
  effectiveAliases,
  parseTsConfig,
  type Aliases,
  type ConfigProblem,
  type TsConfig,
} from "./tsconfig.ts";
import {
  breathe,
  cancelled,
  Gaps,
  MAX_LOCKFILE_BYTES,
  walkProject,
  type Check,
  type ProjectWalk,
} from "./walk.ts";

/** How many of the platform's packages one unit lists. */
export const MAX_UNIT_PACKAGES = 100;

const FILES_QUERY = "code-files";
const MANIFEST_QUERY = "code-manifests";
const SDK_QUERY = "code-other-sdks";
const TRACKING_QUERY = "code-tracking";

const LANGUAGES: Readonly<Record<string, ScriptLanguage>> = {
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
};
const SCRIPT_FILE = /\.([cm]?[jt]s|[jt]sx)$/i;
const COMPONENT_FILE = /\.(?:vue|svelte|astro)$/i;
// In the order one is chosen when a directory holds several; the last two are formats not read.
const LOCKFILES = [
  "package-lock.json",
  "bun.lock",
  "pnpm-lock.yaml",
  "yarn.lock",
  "npm-shrinkwrap.json",
  "bun.lockb",
];
const PACKAGE_JSON = "package.json";
const PNPM_WORKSPACE = "pnpm-workspace.yaml";
// In the order one is chosen when a directory holds several.
const ALIAS_CONFIGS = ["tsconfig.json", "jsconfig.json"];
const DENO_CONFIGS = ["deno.json", "deno.jsonc"];
/** Configuration that says what a specifier names, and files that such a one extends or points to. */
const LINKING_FILE =
  /^(?:(?:tsconfig|jsconfig)[^/]*\.json|[^/]*\.tsconfig\.json|deno\.jsonc?|import_map[^/]*\.json|[^/]*import_map\.json)$/;

export interface ScanOptions {
  root: string;
  pack: CodePack;
  /** Ignore patterns of the project's configuration. */
  ignore: readonly string[];
  /** The directory those patterns are relative to; the root when absent. */
  configDirectory?: string | undefined;
  signal?: AbortSignal | undefined;
  /** Asked wherever the signal is; it throws to end the scan, as past a deadline. */
  check?: Check;
  /** What the loaded rules look for in literals; none when absent. */
  patterns?: LiteralPatterns;
}

/** A literal that holds patterns of the rules, in its file. */
export type CodeLiteral = Literal & { file: string };

/** A read of an environment variable in code, or its name in an environment file. */
export type EnvironmentName = EnvironmentRead & { file: string };

/** A file that declares types the rules look for. */
export interface DeclaringFile {
  file: string;
  /** Their columns from 1. */
  types: DeclaredType[];
}

/** A function's directory, and the file a finding about it names. */
export interface FunctionDirectory {
  path: string;
  file: string;
}

/** An import or re-export of a package, however it is written. */
export interface PackageImport {
  file: string;
  line: number;
  /** From 1. */
  column: number;
  package: string;
  typeOnly: boolean;
}

export interface Scan {
  status: InputStatus;
  /** Null when the status is "not-provided". */
  code: CodeReport | null;
  coverage: CoverageEntry[];
  /** The calls on clients, for the code rules. */
  calls: SdkCall[];
  /** The calls that make clients. */
  factories: FactoryCall[];
  /** The imports of packages in the files that parsed. */
  imports: PackageImport[];
  /** The literals that hold patterns of the rules, their columns from 1. */
  literals: CodeLiteral[];
  /** The environment variables read or assigned by name, their columns from 1. */
  environment: EnvironmentName[];
  /** The files that declare and export types the rules look for. */
  declared: DeclaringFile[];
  /** The inline directives of the files that parsed. */
  directives: (Directive & { file: string })[];
  /** The function directories that hold a source file that was read, in path order. */
  directories: FunctionDirectory[];
  projectConfig: ProjectConfig;
  /**
   * Why a file of the directory that the scan takes was not read or not parsed; null when it was,
   * when the scan takes no file of that name, when none is there or when the configuration ignores it.
   * A link to a directory is one it takes. A submodule, and a name that is not UTF-8, is told unless
   * the configuration ignores it.
   */
  skipReason(path: string, kind?: TrackedKind): SkipReason | null;
}

/** What the index of a repository can hold under a name. */
export type TrackedKind = "file" | "submodule" | "undecodable";

interface State {
  walk: ProjectWalk;
  gaps: Gaps;
  parser: Parser;
  signal: AbortSignal | undefined;
  check: Check;
  patterns: LiteralPatterns;
  /** The source and component files that were read, in path order. */
  read: string[];
  /** The names of the environment files, by their path. */
  environmentFiles: Map<string, EnvironmentRead[]>;
  /** What the parser said of each source file, up to the project's limit. */
  sources: Map<string, FileFacts[]>;
  /** What was counted against the project's limits. */
  kept: Size;
  /** What is kept of each file that parsed counts for, kept or not. */
  sizes: Map<string, Size>;
  /** The files that did not fit in path order, with the specifiers of what was left of them. */
  over: Map<string, Set<string>>;
  /** The listed files that were not parsed, or left out of what is kept. */
  unread: Map<string, SkipReason>;
  /** The files that linking asked for and an ignore source hid. */
  needed: Set<string>;
  /** The files counted as failed; the gaps of each are told. */
  failed: Set<string>;
  /** How many specifiers `over` took; the project's limit bounds them too. */
  specifiers: number;
  /** How the files link, read when first asked for. */
  project?: ResolveProject;
  /** The manifests by their directory. */
  packages: Map<string, PackageEntry>;
  /** The manifests whose `exports` were already said to be cut. */
  capped: Set<string>;
}

const decode = (bytes: Buffer): string => new TextDecoder().decode(bytes);

const at = (path: string, { line, column }: Position): string => `${path}:${line}:${column + 1}`;

/** The text of a listed file; null when it was not read, which the walk's coverage says. */
function readText({ walk, signal, check }: State, path: string): string | null {
  cancelled(signal, check);
  const limit = LOCKFILES.includes(baseName(path)) ? MAX_LOCKFILE_BYTES : undefined;
  const bytes = walk.read(path, limit);
  return bytes === null ? null : decode(bytes);
}

/** The value of a reader, or a gap with its fixed reason and null. */
function accept<T>(state: State, path: string, result: Parsed<T>): T | null {
  if (result.ok) return result.value;
  state.unread.set(path, "parse-failed");
  state.gaps.add(MANIFEST_QUERY, "parse-failed", `not read, ${result.reason}`, path);
  return null;
}

/**
 * A pin is answered by a dependency on its package in any manifest. An alias is not: what uses its
 * key is not linked to the package.
 */
function addMentionGaps(
  state: State,
  manifests: UnitSources["manifests"],
  mentioning: readonly { path: string; mentions: readonly Mention[] }[],
): void {
  const depended = new Set(
    manifests.flatMap(({ manifest }) => manifest.dependencies.map(({ name }) => name)),
  );
  for (const { path, mentions } of mentioning) {
    if (mentions.some(({ name, kind }) => kind === "alias" || !depended.has(name))) {
      const reason = "a platform SDK is named where no dependency on it is read";
      state.gaps.add(MANIFEST_QUERY, "partial", reason, path);
    }
  }
}

async function readManifests(state: State, pack: CodePack): Promise<UnitSources> {
  const manifests: UnitSources["manifests"][number][] = [];
  const pnpmWorkspaces: UnitSources["pnpmWorkspaces"][number][] = [];
  const mentioning: { path: string; mentions: readonly Mention[] }[] = [];
  for (const path of state.walk.files) {
    const name = baseName(path);
    if (name !== PACKAGE_JSON && name !== PNPM_WORKSPACE) continue;
    await breathe(state.signal, state.check);
    const text = readText(state, path);
    if (text === null) continue;
    if (name === PACKAGE_JSON) {
      const manifest = accept(state, path, parsePackageJson(text, path, pack.sdk_packages));
      if (manifest === null) continue;
      const entry = readPackageEntry(text);
      if (entry !== null) state.packages.set(directoryOf(path), entry);
      manifests.push({ path, manifest });
      mentioning.push({ path, mentions: manifest.mentions ?? [] });
    } else {
      const workspace = accept(state, path, parsePnpmWorkspace(text, path, pack.sdk_packages));
      if (workspace === null) continue;
      pnpmWorkspaces.push({ path, packages: workspace.packages });
      mentioning.push({ path, mentions: workspace.mentions });
    }
  }
  addMentionGaps(state, manifests, mentioning);
  return { manifests, pnpmWorkspaces };
}

/** Reads and parses each lockfile once, when a unit that depends on the platform's packages asks. */
function lockReader(state: State): Pick<UnitSources, "lockfileOf" | "lockedVersions"> {
  const listed = new Set(state.walk.files);
  // Parsed lockfiles are large, so one is held: `groupUnits` asks for the units of one in a row.
  let held: { path: string; lockfile: Lockfile | null } | undefined;
  const refusals = new Set<string>();
  const open = (path: string): Lockfile | null => {
    if (held?.path === path) return held.lockfile;
    // Released before the next is parsed.
    held = undefined;
    const text = readText(state, path);
    const lockfile = text === null ? null : accept(state, path, openLockfile(text, path));
    held = { path, lockfile };
    return lockfile;
  };
  const lockfileOf = (directory: string, workspaceRoot: string | null): string | undefined =>
    [directory, ...(workspaceRoot === null ? [] : [workspaceRoot])]
      .flatMap((base) => LOCKFILES.map((file) => (base === "" ? file : `${base}/${file}`)))
      .find((candidate) => listed.has(candidate));
  const lockedVersions = async (
    directory: string,
    workspaceRoot: string | null,
    dependencies: readonly LockedDependency[],
  ): Promise<ReadonlyMap<string, string>> => {
    await breathe(state.signal, state.check);
    const none = new Map<string, string>();
    const path = lockfileOf(directory, workspaceRoot);
    if (path === undefined) return none;
    const read = open(path)?.(directory, dependencies);
    if (read === undefined) return none;
    if (read.ok) return read.value;
    const refusal = JSON.stringify([path, read.reason]);
    if (!refusals.has(refusal)) {
      refusals.add(refusal);
      accept(state, path, read);
    }
    return none;
  };
  return { lockfileOf, lockedVersions };
}

/** A name, range or version of a manifest or lockfile can be any text, a key too (R9). */
function toCodeUnit(state: State, pack: CodePack, unit: Units["units"][number]): CodeUnit {
  const shown = (text: string | null): string | null =>
    text !== null && mayBeShown(text, pack.key_shapes) ? text : null;
  const packages = new Map<string, CodeUnit["sdk_packages"][number]>();
  for (const { name, range, lockedVersion } of unit.dependencies) {
    const entry = { name, range: shown(range), locked: shown(lockedVersion) };
    packages.set(JSON.stringify(entry), entry);
  }
  const sorted = [...packages].sort(([a], [b]) => compareText(a, b)).map(([, entry]) => entry);
  const path = unit.directory === "" ? "." : unit.directory;
  if (sorted.length > MAX_UNIT_PACKAGES) {
    const reason = `over ${MAX_UNIT_PACKAGES} platform packages in one unit`;
    state.gaps.add(MANIFEST_QUERY, "limit-exceeded", reason, path);
  }
  return { path, name: shown(unit.name), sdk_packages: sorted.slice(0, MAX_UNIT_PACKAGES) };
}

async function readUnits(state: State, pack: CodePack): Promise<CodeUnit[]> {
  const grouped = await groupUnits({
    ...(await readManifests(state, pack)),
    ...lockReader(state),
  });
  const unsettled = grouped.units.some((unit) =>
    unit.dependencies.some((dependency) => dependency.lockedVersion === null),
  );
  // A pattern that was not applied costs a membership, and with it only a locked version.
  if (grouped.unsupportedPatterns > 0 && unsettled) {
    state.gaps.add(MANIFEST_QUERY, "partial", "a workspace pattern is not supported");
  }
  if (!grouped.complete) {
    const reason = "not every unit or workspace membership was worked out";
    state.gaps.add(MANIFEST_QUERY, "limit-exceeded", reason);
  }
  return grouped.units.map((unit) => toCodeUnit(state, pack, unit));
}

/** A platform SDK in a language whose code is not read is a gap, not silence. */
async function readOtherSdks(state: State, pack: CodePack): Promise<void> {
  for (const path of state.walk.files) {
    const name = baseName(path);
    const matching = pack.other_sdks.filter((entry) =>
      entry.manifests.some((pattern) => globMatches(pattern, name)),
    );
    if (matching.length === 0) continue;
    await breathe(state.signal, state.check);
    const text = readText(state, path);
    if (text === null) continue;
    for (const match of accept(state, path, matchSdkManifest(text, path, matching)) ?? []) {
      if (!match.read) {
        const reason = `not checked for a ${match.language} SDK`;
        state.gaps.add(SDK_QUERY, "parse-failed", reason, path);
      } else if (match.packages.length > 0) {
        const reason = `a ${match.language} SDK is declared and ${match.language} code is not read`;
        state.gaps.add(SDK_QUERY, "unsupported-language", reason, path);
      } else if (match.mentioned === true) {
        const reason = `a ${match.language} SDK is named and no declaration of it was read`;
        state.gaps.add(SDK_QUERY, "partial", reason, path);
      }
    }
  }
}

const NOTHING: Size = { entries: 0, members: 0 };

const plus = (a: Size, b: Size): Size => ({
  entries: a.entries + b.entries,
  members: a.members + b.members,
});

/** The gap's wording for the first of the project's limits that `size` passes; null for none. */
function passed({ entries, members }: Size): string | null {
  if (entries > MAX_PROJECT_NODES) return overEntries(MAX_PROJECT_NODES);
  return members > MAX_PROJECT_MEMBERS ? overMembers(MAX_PROJECT_MEMBERS) : null;
}

function leftOut(state: State, path: string, reason: string): void {
  state.unread.set(path, "not-read");
  state.gaps.add(TRACKING_QUERY, "limit-exceeded", reason, path);
}

/** Counts what is kept of a file against the project's limits; false when it no longer fits. */
function fits(state: State, path: string, size: Size): boolean {
  state.kept = plus(state.kept, size);
  const reason = passed(state.kept);
  if (reason !== null) leftOut(state, path, reason);
  return reason === null;
}

/** Keeps the facts while they fit; of a file past a limit, only what it imports. */
function keep(state: State, path: string, facts: FileFacts): void {
  const size = sizeOf(facts);
  state.sizes.set(path, plus(state.sizes.get(path) ?? NOTHING, size));
  state.kept = plus(state.kept, size);
  if (passed(state.kept) === null) {
    const blocks = state.sources.get(path);
    if (blocks) blocks.push(facts);
    else state.sources.set(path, [facts]);
    return;
  }
  const specifiers = state.over.get(path) ?? new Set<string>();
  state.over.set(path, specifiers);
  for (const { specifier } of facts.imports) {
    // One written many times takes one place, so that it cannot spend what later files need.
    if (specifiers.has(specifier)) continue;
    if (state.specifiers >= MAX_PROJECT_NODES) return;
    state.specifiers++;
    specifiers.add(specifier);
  }
}

/**
 * Adds the gap of a file, or of a part of one, that was not parsed. A second pass over a file that
 * failed meets what the first one told; nothing is kept for each gap, as a file can hold very many.
 */
function unparsed(
  state: State,
  path: string,
  status: CoverageStatus,
  reason: string,
  where = path,
): void {
  state.unread.set(path, "parse-failed");
  if (!state.failed.has(path)) state.gaps.add(FILES_QUERY, status, reason, where);
}

/** The facts of the source; null when it did not parse, which is a gap at its position. */
async function parse(state: State, path: string, source: Source): Promise<FileFacts | null> {
  cancelled(state.signal, state.check);
  let result;
  try {
    result = await state.parser.parse({ ...source, patterns: state.patterns });
  } catch {
    throw new RuntimeError("The code scan cannot start its parser.");
  }
  if (result.ok) return result.facts;
  const { reason, line, column } = result;
  const where = line === null || column === null ? path : at(path, { offset: 0, line, column });
  const failed = reason === "syntax" || reason === "internal-error";
  const status: CoverageStatus = failed ? "parse-failed" : "limit-exceeded";
  const wording = reason === "syntax" ? "syntax error" : `not parsed, ${reason}`;
  unparsed(state, path, status, wording, where);
  return null;
}

function languageOf(path: string): ScriptLanguage | undefined {
  const extension = SCRIPT_FILE.exec(path)?.[1]?.toLowerCase();
  return extension === undefined ? undefined : LANGUAGES[extension];
}

/**
 * Parses a script file, or the script blocks of a component file, and hands over the facts of each
 * that parsed; false when any part of its code was not read.
 */
async function parseFile(
  state: State,
  path: string,
  text: string,
  take: (facts: FileFacts) => void,
): Promise<boolean> {
  const one = async (source: Source): Promise<boolean> => {
    const facts = await parse(state, path, source);
    if (facts !== null) take(facts);
    return facts !== null;
  };
  const language = languageOf(path);
  if (language !== undefined) return one({ text, language });
  const read = readScriptBlocks(text, path);
  if (!read.ok) {
    unparsed(state, path, "limit-exceeded", `not parsed, ${read.reason}`);
    return false;
  }
  const { blocks, otherLanguages, unterminated } = read.value;
  let whole = otherLanguages.length === 0 && unterminated === null;
  for (const position of otherLanguages) {
    const reason = "a script block in another language is not read";
    unparsed(state, path, "unsupported-language", reason, at(path, position));
  }
  if (unterminated !== null) {
    const reason = "not read past a tag, comment or block that never closes";
    unparsed(state, path, "parse-failed", reason, at(path, unterminated));
  }
  for (const { content, language, start } of blocks) {
    if (!(await one({ text: content, language, start }))) whole = false;
  }
  return whole;
}

/**
 * The facts of a file that was parsed before. A file that no longer reads or parses is a gap and is
 * counted so; one that had failed stays failed.
 */
async function parseAgain(
  state: State,
  path: string,
  files: CodeReport["files"],
): Promise<FileFacts[]> {
  const blocks: FileFacts[] = [];
  const counted = state.failed.has(path) ? "failed" : "parsed";
  const text = readText(state, path);
  if (text === null) {
    files[counted]--;
    files.skipped++;
  } else if (!(await parseFile(state, path, text, (facts) => blocks.push(facts)))) {
    files[counted]--;
    files.failed++;
  }
  return blocks;
}

/**
 * Spends the project's limits, when path order did not fit them, on the files that import a package that
 * makes or types clients, then on those that import such a file, then on the rest, each group in path
 * order. What is kept stays in path order.
 */
async function chooseKept(state: State, pack: CodePack, files: CodeReport["files"]): Promise<void> {
  const resolve = createResolver(await projectOf(state, pack));
  const packages = new Set([...pack.factories, ...pack.client_types].map((one) => one.package));
  const paths = state.read.filter((path) => state.sizes.has(path));
  const imports = async (path: string, wanted: (found: ReturnType<typeof resolve>) => boolean) => {
    await breathe(state.signal, state.check);
    const kept = state.sources.get(path) ?? [];
    const specifiers = [
      ...kept.flatMap((block) => block.imports.map(({ specifier }) => specifier)),
      ...(state.over.get(path) ?? []),
    ];
    return specifiers.some((specifier) => wanted(resolve(path, specifier)));
  };
  const makers = new Set<string>();
  for (const path of paths) {
    const found = await imports(path, (to) => to?.kind === "package" && packages.has(to.name));
    if (found) makers.add(path);
  }
  const users = new Set<string>();
  for (const path of paths) {
    if (makers.has(path)) continue;
    const found = await imports(path, (to) => to?.kind === "module" && makers.has(to.path));
    if (found) users.add(path);
  }
  const rest = paths.filter((path) => !makers.has(path) && !users.has(path));
  const chosen = new Set<string>();
  let total = NOTHING;
  // The limit that ended the choosing, which is why each other file is left out.
  let reason = "";
  for (const path of [...makers, ...users, ...rest]) {
    const next = plus(total, state.sizes.get(path) ?? NOTHING);
    const over = passed(next);
    if (over !== null) {
      reason = over;
      break;
    }
    total = next;
    chosen.add(path);
  }
  // What the environment files may still fill is counted from what is kept.
  state.kept = total;
  // Dropped before anything is parsed again, so that no more than the limit is held.
  for (const path of paths) {
    if (chosen.has(path)) continue;
    state.sources.delete(path);
    leftOut(state, path, reason);
  }
  const sources = new Map<string, FileFacts[]>();
  for (const path of paths) {
    if (!chosen.has(path)) continue;
    await breathe(state.signal, state.check);
    const again = state.over.has(path);
    const kept = again ? await parseAgain(state, path, files) : state.sources.get(path);
    sources.set(path, kept ?? []);
  }
  state.sources = sources;
}

/**
 * Whether the file imports something too long to follow: what was not kept, or a URL that was cut and
 * that the file's import map may name, with or without what was cut.
 */
async function losesImport(
  state: State,
  pack: CodePack,
  path: string,
  blocks: readonly FileFacts[],
): Promise<boolean> {
  if (blocks.some((facts) => facts.longSpecifier)) return true;
  const cut = blocks.flatMap((facts) => facts.cutSpecifiers);
  if (cut.length === 0) return false;
  const map = nearest((await projectOf(state, pack)).importMaps, path);
  return map !== undefined && mayNameWhole(map, path, cut);
}

async function parseFiles(state: State, pack: CodePack): Promise<CodeReport["files"]> {
  const files = { parsed: 0, skipped: 0, failed: 0 };
  for (const path of state.walk.files) {
    if (languageOf(path) === undefined && !COMPONENT_FILE.test(path)) continue;
    await breathe(state.signal, state.check);
    const text = readText(state, path);
    if (text === null) {
      files.skipped++;
      continue;
    }
    state.read.push(path);
    const blocks: FileFacts[] = [];
    const whole = await parseFile(state, path, text, (facts) => blocks.push(facts));
    for (const facts of blocks) keep(state, path, facts);
    // Told here and not on a second pass, so once for a file.
    if (await losesImport(state, pack, path, blocks)) {
      const reason = `an import specifier or imported name over ${MAX_TEXT_LENGTH} characters is not followed`;
      state.gaps.add(TRACKING_QUERY, "limit-exceeded", reason, path);
    }
    if (!whole) state.failed.add(path);
    files[whole ? "parsed" : "failed"]++;
  }
  if (state.over.size > 0) await chooseKept(state, pack, files);
  return files;
}

async function readEnvironmentFiles(state: State): Promise<void> {
  const pause = (): Promise<void> => breathe(state.signal, state.check);
  for (const path of state.walk.files) {
    if (!ENVIRONMENT_FILE.test(baseName(path))) continue;
    await pause();
    const text = readText(state, path);
    if (text === null) continue;
    const { names, stopped } = await environmentNames(text, pause);
    if (stopped) {
      state.unread.set(path, "parse-failed");
      const reason = "not read past a line whose value cannot be told apart";
      state.gaps.add(FILES_QUERY, "parse-failed", reason, path);
    }
    if (fits(state, path, { entries: names.length, members: 0 }))
      state.environmentFiles.set(path, names);
  }
}

/** What the scan says of literals, environment names and declared types, each with its file. */
function placesOf(state: State): Pick<Scan, "literals" | "environment" | "declared"> {
  const placed = <T extends { column: number }>(file: string, all: readonly T[]) =>
    all.map((one) => ({ ...one, column: one.column + 1, file }));
  const sources = [...state.sources];
  return {
    literals: sources.flatMap(([file, blocks]) =>
      blocks.flatMap(({ literals }) => placed(file, literals)),
    ),
    environment: [
      ...sources.flatMap(([file, blocks]) =>
        blocks.flatMap(({ environment }) => placed(file, environment)),
      ),
      ...[...state.environmentFiles].flatMap(([file, names]) => placed(file, names)),
    ],
    declared: sources.flatMap(([file, blocks]) => {
      const types = blocks.flatMap(({ declared }) => declared);
      // A declaration has no file of its own: the site is the file.
      return types.length === 0
        ? []
        : [{ file, types: types.map((one) => ({ ...one, column: one.column + 1 })) }];
    }),
  };
}

/**
 * The direct children of a parent directory of the pack that hold a source file, at any depth below
 * them. The file is an entry file directly in the directory, else the first source file.
 */
function functionDirectories(pack: CodePack, read: readonly string[]): FunctionDirectory[] {
  const { parent, entries } = pack.functions;
  const found = new Map<string, string>();
  for (const file of read) {
    const segments = file.split("/");
    for (let end = 1; end < segments.length; end++) {
      const path = segments.slice(0, end).join("/");
      const above = directoryOf(path);
      if (above !== parent && !above.endsWith(`/${parent}`)) continue;
      if (!found.has(path)) found.set(path, file);
    }
  }
  const listed = new Set(read);
  return [...found]
    .sort(([a], [b]) => compareText(a, b))
    .map(([path, first]) => ({
      path,
      file: entries.map((name) => `${path}/${name}`).find((one) => listed.has(one)) ?? first,
    }));
}

/** The first of `names` in each directory that has one. */
function configsOf(files: readonly string[], names: readonly string[]): [string, string][] {
  const found = new Map<string, string>();
  const rank = (path: string): number => names.indexOf(baseName(path));
  for (const path of files) {
    if (rank(path) === -1) continue;
    const directory = directoryOf(path);
    const before = found.get(directory);
    if (before === undefined || rank(path) < rank(before)) found.set(directory, path);
  }
  return [...found];
}

async function readAliases(state: State): Promise<Map<string, Aliases>> {
  const configs = new Map<string, TsConfig | null>();
  const load = (path: string): TsConfig | null | undefined => {
    let config = configs.get(path);
    if (config !== undefined) return config;
    const found = state.walk.find(path);
    if (found === "ignored") state.needed.add(path);
    if (found === "absent" || found === "ignored") return undefined;
    if (found === "blocked") {
      const reason = "an extended configuration that is not a plain file is not read";
      state.gaps.add(TRACKING_QUERY, "partial", reason, path);
      config = null;
    } else {
      const text = readText(state, path);
      config = text === null ? null : accept(state, path, parseTsConfig(text));
    }
    configs.set(path, config);
    return config;
  };
  const locate = packageConfigLocator(state.packages, capped(state));
  const aliases = new Map<string, Aliases>();
  for (const [directory, path] of configsOf(state.walk.files, ALIAS_CONFIGS)) {
    await breathe(state.signal, state.check);
    const problem = (kind: ConfigProblem): void => {
      // A file that is not there is often generated; what it would name is then not followed.
      if (kind === "missing") return;
      if (kind === "outside") {
        const outside =
          "its extends names a path that is not followed (outside the scanned directory, " +
          "absolute, or with a backslash or NUL)";
        state.gaps.add(TRACKING_QUERY, "partial", outside, path);
        return;
      }
      const reason = "its chain of extended files is too long";
      state.gaps.add(TRACKING_QUERY, "limit-exceeded", reason, path);
    };
    const found = effectiveAliases(path, load, problem, locate);
    aliases.set(directory, found);
  }
  return aliases;
}

function readImportMap(state: State, path: string): ImportMap | null {
  const text = readText(state, path);
  return text === null ? null : accept(state, path, parseImportMap(text, path));
}

async function readImportMaps(state: State): Promise<Map<string, ImportMap>> {
  const maps = new Map<string, ImportMap>();
  for (const [directory, path] of configsOf(state.walk.files, DENO_CONFIGS)) {
    await breathe(state.signal, state.check);
    let map = readImportMap(state, path);
    if (map === null) continue;
    // Deno reads the file named by `importMap` only where the configuration has no map of its own.
    const pointer = map.importMap;
    if (pointer !== null && map.imports.size === 0 && map.scopes.size === 0) {
      const found = pointer.kind === "project" ? state.walk.find(pointer.path) : null;
      if (pointer.kind === "project" && found === "ignored") state.needed.add(pointer.path);
      if (pointer.kind === "project" && found === "listed") {
        map = readImportMap(state, pointer.path) ?? map;
      } else {
        const reason = "the import map it names is not read";
        state.gaps.add(TRACKING_QUERY, "partial", reason, path);
      }
    }
    maps.set(directory, map);
  }
  return maps;
}

/** Says once for each manifest that its `exports` were cut. */
function capped(state: State): (manifest: string) => void {
  return (manifest) => {
    if (state.capped.has(manifest)) return;
    state.capped.add(manifest);
    const reason = "its exports have too many patterns";
    state.gaps.add(TRACKING_QUERY, "limit-exceeded", reason, manifest);
  };
}

async function projectOf(state: State, pack: CodePack): Promise<ResolveProject> {
  if (state.project) return state.project;
  const importable = state.walk.files.filter(
    (path) => SCRIPT_FILE.test(path) || COMPONENT_FILE.test(path),
  );
  state.project = {
    files: new Set(importable),
    aliases: await readAliases(state),
    importMaps: await readImportMaps(state),
    packages: state.packages,
    moduleUrls: pack.module_urls,
    capped: capped(state),
  };
  return state.project;
}

/** Links the files and follows the clients through them. */
async function track(state: State, pack: CodePack) {
  const project = await projectOf(state, pack);
  const files: SourceFile[] = [...state.sources].map(([path, blocks]) => ({ path, blocks }));
  const resolve = createResolver(project);
  const tracked = await trackClients({
    pack,
    files,
    resolve,
    autoImports: createAutoImports(project),
    declares: (path, name) => nearest(state.packages, path)?.declared.has(name) === true,
    signal: state.signal,
    check: state.check,
  });
  for (const { reason, file, line } of tracked.limited) {
    const where = line === null ? file : `${file}:${line}`;
    state.gaps.add(TRACKING_QUERY, "limit-exceeded", reason, where);
  }
  const imports = files.flatMap(({ path, blocks }) =>
    blocks.flatMap((block) =>
      block.imports.flatMap(({ specifier, typeOnly, line, column }): PackageImport[] => {
        const found = resolve(path, specifier);
        if (found?.kind !== "package") return [];
        // What has no shape of a package name is left out, as a loader string, which can be any text (R9).
        // An unresolved alias shaped like a package name cannot be told from one and is recorded.
        if (!isRegistryName(found.name) || !mayBeShown(found.name, pack.key_shapes)) return [];
        return [{ file: path, line, column: column + 1, package: found.name, typeOnly }];
      }),
    ),
  );
  return { calls: tracked.calls, factories: tracked.factories, imports };
}

function isWanted(pack: CodePack): (path: string) => boolean {
  const names = new Set([PACKAGE_JSON, PNPM_WORKSPACE, ...LOCKFILES]);
  const patterns = pack.other_sdks.flatMap((entry) => entry.manifests);
  return (path) => {
    const name = baseName(path);
    return (
      SCRIPT_FILE.test(name) ||
      COMPONENT_FILE.test(name) ||
      LINKING_FILE.test(name) ||
      names.has(name) ||
      isConfigFile(pack, path) ||
      ENVIRONMENT_FILE.test(name) ||
      patterns.some((pattern) => globMatches(pattern, name))
    );
  };
}

function skipReasons(
  walk: ProjectWalk,
  { unread, needed }: Pick<State, "unread" | "needed">,
  wanted: (path: string) => boolean,
): Scan["skipReason"] {
  const listed = new Set(walk.files);
  // Followed by no one here: the target is only asked whether it is a directory.
  const linkedDirectory = (path: string): boolean => {
    const at = join(walk.root, path);
    try {
      return lstatSync(at).isSymbolicLink() && statSync(at).isDirectory();
    } catch {
      return false;
    }
  };
  return (path, kind = "file") => {
    // A submodule has ignore files of its own, and a name that is not UTF-8 is never opened.
    if (kind !== "file") {
      if (walk.configIgnores(path, kind === "submodule")) return null;
      return kind === "submodule" ? "submodule" : "not-read";
    }
    if (listed.has(path)) return walk.unread.get(path) ?? unread.get(path) ?? null;
    return wanted(path) || needed.has(path) || linkedDirectory(path) ? walk.passedOver(path) : null;
  };
}

/**
 * Reads the manifests, lockfiles and source files below `root` and parses the sources. Nothing of the
 * project is executed.
 */
export async function scanProject(options: ScanOptions): Promise<Scan> {
  const { pack, signal, check } = options;
  cancelled(signal, check);
  const wanted = isWanted(pack);
  const walk = await walkProject({
    root: options.root,
    defaultPatterns: pack.ignore,
    configPatterns: options.ignore,
    configDirectory: options.configDirectory,
    signal,
    check,
    wanted,
    // A configuration may extend a file of any `.json` name.
    linkable: (path) => path.endsWith(".json"),
  });
  const parser = createParser();
  const state: State = {
    walk,
    gaps: new Gaps(),
    parser,
    signal,
    check,
    patterns: options.patterns ?? NO_PATTERNS,
    read: [],
    environmentFiles: new Map(),
    sources: new Map(),
    kept: { entries: 0, members: 0 },
    sizes: new Map(),
    over: new Map(),
    unread: new Map(),
    needed: new Set(),
    specifiers: 0,
    failed: new Set(),
    packages: new Map(),
    capped: new Set(),
  };
  try {
    const units = await readUnits(state, pack);
    await readOtherSdks(state, pack);
    const files = await parseFiles(state, pack);
    await readEnvironmentFiles(state);
    const projectConfig = await readProjectConfig(pack, walk, parser, signal, check, (path, why) =>
      state.unread.set(path, why),
    );
    const tracked = {
      ...(await track(state, pack)),
      ...placesOf(state),
      directives: [...state.sources].flatMap(([file, blocks]) =>
        blocks.flatMap(({ directives }) => directives.map((one) => ({ file, ...one }))),
      ),
      directories: functionDirectories(pack, state.read),
      projectConfig,
      skipReason: skipReasons(walk, state, wanted),
    };
    // An abort during the last unit of work is seen only after one more turn.
    await breathe(signal, check);
    const coverage = [...walk.coverage(), ...state.gaps.entries()];
    const passedOver = walk.links + IGNORE_SOURCES.reduce((n, by) => n + walk.skipped[by], 0);
    // A configuration file is its own input, not code.
    const code = walk.files.some((path) => !isConfigFile(pack, path));
    if (coverage.length === 0 && !code && passedOver === 0) {
      return { status: "not-provided", code: null, coverage, ...tracked };
    }
    return {
      status: coverage.length === 0 ? "scanned" : "incomplete",
      code: {
        units,
        files,
        ignored: IGNORE_SOURCES.map((source) => ({ source, skipped: walk.skipped[source] })),
        links_skipped: walk.links,
      },
      coverage,
      ...tracked,
    };
  } finally {
    await parser.close();
  }
}
