// The code scan of one directory: what is read of it, and what was skipped or missed. Everything it
// returns is project text that a reader accepted as plain, a count or fixed wording (R9).
import { globMatches } from "../engine/match.ts";
import { compareText } from "../model/canonical.ts";
import type { CoverageStatus, InputStatus } from "../model/enumerations.ts";
import { IGNORE_SOURCES } from "../model/enumerations.ts";
import { RuntimeError } from "../model/errors.ts";
import type { CodeReport, CodeUnit } from "../model/report.ts";
import type { CodePack } from "../model/rule.ts";
import type { CoverageEntry } from "../model/snapshot.ts";
import { baseName, type Parsed } from "./input.ts";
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
import { createParser, type Parser, type Source } from "./parse.ts";
import { readScriptBlocks, type Position, type ScriptLanguage } from "./script-blocks.ts";
import { breathe, cancelled, Gaps, walkProject, type ProjectWalk } from "./walk.ts";

/** How many of the platform's packages one unit lists. */
export const MAX_UNIT_PACKAGES = 100;

const FILES_QUERY = "code-files";
const MANIFEST_QUERY = "code-manifests";
const SDK_QUERY = "code-other-sdks";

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

export interface ScanOptions {
  root: string;
  pack: CodePack;
  /** Ignore patterns of the project's configuration. */
  ignore: readonly string[];
  /** The directory those patterns are relative to; the root when absent. */
  configDirectory?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface Scan {
  status: InputStatus;
  /** Null when the status is "not-provided". */
  code: CodeReport | null;
  coverage: CoverageEntry[];
}

interface State {
  walk: ProjectWalk;
  gaps: Gaps;
  parser: Parser;
  signal: AbortSignal | undefined;
}

const decode = (bytes: Buffer): string => new TextDecoder().decode(bytes);

const at = (path: string, { line, column }: Position): string => `${path}:${line}:${column + 1}`;

/** The text of a listed file; null when it was not read, which the walk's coverage says. */
function readText({ walk, signal }: State, path: string): string | null {
  cancelled(signal);
  const bytes = walk.read(path);
  return bytes === null ? null : decode(bytes);
}

/** The value of a reader, or a gap with its fixed reason and null. */
function accept<T>(state: State, path: string, result: Parsed<T>): T | null {
  if (result.ok) return result.value;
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
    await breathe(state.signal);
    const text = readText(state, path);
    if (text === null) continue;
    if (name === PACKAGE_JSON) {
      const manifest = accept(state, path, parsePackageJson(text, path, pack.sdk_packages));
      if (manifest === null) continue;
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
function lockReader(state: State): NonNullable<UnitSources["lockedVersions"]> {
  const listed = new Set(state.walk.files);
  const opened = new Map<string, Lockfile | null>();
  const refusals = new Set<string>();
  const open = (path: string): Lockfile | null => {
    let lockfile = opened.get(path);
    if (lockfile === undefined) {
      const text = readText(state, path);
      lockfile = text === null ? null : accept(state, path, openLockfile(text, path));
      opened.set(path, lockfile);
    }
    return lockfile;
  };
  return async (directory, workspaceRoot, dependencies: readonly LockedDependency[]) => {
    await breathe(state.signal);
    const none = new Map<string, string>();
    const directories = [directory, ...(workspaceRoot === null ? [] : [workspaceRoot])];
    const path = directories
      .flatMap((base) => LOCKFILES.map((file) => (base === "" ? file : `${base}/${file}`)))
      .find((candidate) => listed.has(candidate));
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
}

function toCodeUnit(state: State, unit: Units["units"][number]): CodeUnit {
  const packages = new Map<string, CodeUnit["sdk_packages"][number]>();
  for (const { name, range, lockedVersion } of unit.dependencies) {
    const entry = { name, range, locked: lockedVersion };
    packages.set(JSON.stringify(entry), entry);
  }
  const sorted = [...packages].sort(([a], [b]) => compareText(a, b)).map(([, entry]) => entry);
  const path = unit.directory === "" ? "." : unit.directory;
  if (sorted.length > MAX_UNIT_PACKAGES) {
    const reason = `over ${MAX_UNIT_PACKAGES} platform packages in one unit`;
    state.gaps.add(MANIFEST_QUERY, "limit-exceeded", reason, path);
  }
  return { path, name: unit.name, sdk_packages: sorted.slice(0, MAX_UNIT_PACKAGES) };
}

async function readUnits(state: State, pack: CodePack): Promise<CodeUnit[]> {
  const grouped = await groupUnits({
    ...(await readManifests(state, pack)),
    lockedVersions: lockReader(state),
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
  return grouped.units.map((unit) => toCodeUnit(state, unit));
}

/** A platform SDK in a language whose code is not read is a gap, not silence. */
async function readOtherSdks(state: State, pack: CodePack): Promise<void> {
  for (const path of state.walk.files) {
    const name = baseName(path);
    const matching = pack.other_sdks.filter((entry) =>
      entry.manifests.some((pattern) => globMatches(pattern, name)),
    );
    if (matching.length === 0) continue;
    await breathe(state.signal);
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

/** Whether the source parsed; a failure is a gap at its position. */
async function parse(state: State, path: string, source: Source): Promise<boolean> {
  cancelled(state.signal);
  let result;
  try {
    result = await state.parser.parse(source);
  } catch {
    throw new RuntimeError("The code scan cannot start its parser.");
  }
  if (result.ok) return true;
  const { reason, line, column } = result;
  const where = line === null || column === null ? path : at(path, { offset: 0, line, column });
  const status: CoverageStatus = reason === "syntax" ? "parse-failed" : "limit-exceeded";
  const wording = reason === "syntax" ? "syntax error" : `not parsed, ${reason}`;
  state.gaps.add(FILES_QUERY, status, wording, where);
  return false;
}

/** Parses the script blocks of a component file; false when any part of its code was not read. */
async function parseComponent(state: State, path: string, text: string): Promise<boolean> {
  const read = readScriptBlocks(text, path);
  if (!read.ok) {
    state.gaps.add(FILES_QUERY, "limit-exceeded", `not parsed, ${read.reason}`, path);
    return false;
  }
  const { blocks, otherLanguages, unterminated } = read.value;
  let whole = otherLanguages.length === 0 && unterminated === null;
  for (const position of otherLanguages) {
    const reason = "a script block in another language is not read";
    state.gaps.add(FILES_QUERY, "unsupported-language", reason, at(path, position));
  }
  if (unterminated !== null) {
    const reason = "not read past a tag, comment or block that never closes";
    state.gaps.add(FILES_QUERY, "parse-failed", reason, at(path, unterminated));
  }
  for (const { content, language, start } of blocks) {
    if (!(await parse(state, path, { text: content, language, start }))) whole = false;
  }
  return whole;
}

async function parseFiles(state: State): Promise<CodeReport["files"]> {
  const files = { parsed: 0, skipped: 0, failed: 0 };
  for (const path of state.walk.files) {
    const extension = SCRIPT_FILE.exec(path)?.[1]?.toLowerCase();
    const language = extension === undefined ? undefined : LANGUAGES[extension];
    if (language === undefined && !COMPONENT_FILE.test(path)) continue;
    await breathe(state.signal);
    const text = readText(state, path);
    if (text === null) {
      files.skipped++;
      continue;
    }
    const whole =
      language === undefined
        ? await parseComponent(state, path, text)
        : await parse(state, path, { text, language });
    files[whole ? "parsed" : "failed"]++;
  }
  return files;
}

function isWanted(pack: CodePack): (path: string) => boolean {
  const names = new Set([PACKAGE_JSON, PNPM_WORKSPACE, ...LOCKFILES]);
  const patterns = pack.other_sdks.flatMap((entry) => entry.manifests);
  return (path) => {
    const name = baseName(path);
    return (
      SCRIPT_FILE.test(name) ||
      COMPONENT_FILE.test(name) ||
      names.has(name) ||
      patterns.some((pattern) => globMatches(pattern, name))
    );
  };
}

/**
 * Reads the manifests, lockfiles and source files below `root` and parses the sources. Nothing of the
 * project is executed, and no rule looks at it yet.
 */
export async function scanProject(options: ScanOptions): Promise<Scan> {
  const { pack, signal } = options;
  cancelled(signal);
  const walk = await walkProject({
    root: options.root,
    defaultPatterns: pack.ignore,
    configPatterns: options.ignore,
    configDirectory: options.configDirectory,
    signal,
    wanted: isWanted(pack),
  });
  const parser = createParser();
  const state: State = { walk, gaps: new Gaps(), parser, signal };
  try {
    const units = await readUnits(state, pack);
    await readOtherSdks(state, pack);
    const files = await parseFiles(state);
    // An abort during the last unit of work is seen only after one more turn.
    await breathe(signal);
    const coverage = [...walk.coverage(), ...state.gaps.entries()];
    const passedOver = walk.links + IGNORE_SOURCES.reduce((n, by) => n + walk.skipped[by], 0);
    if (coverage.length === 0 && walk.files.length === 0 && passedOver === 0) {
      return { status: "not-provided", code: null, coverage };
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
    };
  } finally {
    await parser.close();
  }
}
