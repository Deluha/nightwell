// What `check --trusted-ref` takes from the trusted commit, at the paths the head's own run would use,
// and how the head's files differ from it. Everything of the head is hostile.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { configChanges, type ConfigAt } from "../gate/changes.ts";
import { BASELINE_FILE_NAME, type Baseline, type GateChange } from "../model/baseline.ts";
import { canonicalJson } from "../model/canonical.ts";
import { CONFIG_FILE_NAME, MAX_CONFIG_BYTES, type Config } from "../model/config.ts";
import { ConfigurationError, InputFormatError, UsageError } from "../model/errors.ts";
import { MAX_DOCUMENT_BYTES, parseBaseline } from "../model/parse.ts";
import { toolName, toolVersion } from "../tool-version.ts";
import type { Arguments } from "./args.ts";
import {
  ConfigFileError,
  exists,
  loadConfig,
  readConfig,
  repositoryRoot,
  type LoadedConfig,
} from "./config.ts";
import {
  CONNECTION_STRING_PLACEHOLDER,
  containsConnectionString,
  quote,
  readRegularBytes,
  readRegularFile,
} from "./files.ts";
import type { Io } from "./io.ts";
import {
  FILE_MODES,
  GitError,
  isInside,
  isSubmodule,
  listTree,
  openRepository,
  readTrustedFile,
  resolveCommit,
  type GitSetting,
  type Repository,
} from "./trusted-ref.ts";

const MAX_MANIFEST_BYTES = 1024 * 1024;
// Far above what a pack holds; a directory over one of these counts as changed.
const MAX_PACK_ENTRIES = 1_000;
const MAX_PACK_DEPTH = 8;
const MAX_PACK_BYTES = 32 * 1024 * 1024;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];

export interface TrustedSources {
  repository: Repository;
  commit: string;
  /** The ref's configuration, which the scan runs with. */
  config: LoadedConfig | null;
  /** The ref's gate baseline, which the scan is compared with. */
  baseline: Baseline;
  changes: GateChange[];
  /** Whether `--rules` names a directory of the repository that is as the ref has it. */
  externalPackHeld: boolean;
  /** Whether the ref's `package.json` names the running version of this package. */
  builtInPackHeld: boolean;
}

export interface TrustedRequest {
  args: Arguments;
  ref: string;
  io: Io;
  parse: (text: string) => Config;
  keyShapes: readonly string[];
  /** The scanned directory, absolute. */
  directory: string;
  setting: GitSetting;
}

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Whether the path goes through a link that a repository holds, which the head could have made. */
function throughLink(path: string): boolean {
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    if (isLink(at) && repositoryRoot(dirname(at)) !== null) return true;
  }
  return false;
}

function refuseLink(path: string): void {
  if (throughLink(path)) {
    throw new ConfigurationError(
      `The path ${quote(path)} goes through a symbolic link of the repository, which --trusted-ref does not follow.`,
    );
  }
}

/** The path as the repository names it, or null when it is outside, by name and as resolved. */
export function repositoryPath(root: string, path: string): string | null {
  const named = (from: string, to: string): string | null =>
    isInside(from, to) ? relative(from, to).split(sep).join("/") : null;
  const direct = named(root, path);
  if (direct !== null) return direct;
  // The longest part of the path that exists, resolved, with the rest put back.
  for (let at = path; ; at = dirname(at)) {
    try {
      return named(realpathSync(root), join(realpathSync(at), relative(at, path)));
    } catch {
      if (dirname(at) === at) return null;
    }
  }
}

/** The absolute path of a file a flag names; a connection string put there is not echoed (R9). */
function given(io: Io, cwd: string, value: string): string {
  if (containsConnectionString(value)) {
    throw new ConfigurationError(
      `The file ${CONNECTION_STRING_PLACEHOLDER} cannot be read. Check the path and its permissions.`,
    );
  }
  return resolve(io.cwd ?? cwd, value);
}

function ofRepository(root: string, path: string, flag: string): string {
  const found = repositoryPath(root, path);
  if (found !== null) return found;
  throw new ConfigurationError(
    `With --trusted-ref, ${flag} names a file of the repository; ${quote(path)} is outside it.`,
  );
}

/** What a configuration file of the repository is called, relative to the scanned directory. */
const fromScanned = (directory: string, root: string, path: string): string =>
  relative(directory, join(root, path)).split(sep).join("/");

/** The configuration of the ref: the file `--config` names there, else the one discovery finds. */
async function trustedConfig(
  request: TrustedRequest,
  repository: Repository,
  commit: string,
): Promise<LoadedConfig | null> {
  const { args, directory, parse, keyShapes, setting, io } = request;
  const { root } = repository;
  let candidates: string[] = [];
  if (args.config === undefined) {
    for (let dir = directory; ; dir = dirname(dir)) {
      candidates.push(ofRepository(root, join(dir, CONFIG_FILE_NAME), "--config"));
      if (dir === root || dirname(dir) === dir) break;
    }
  } else {
    const file = given(io, setting.cwd, args.config);
    // The ignore patterns apply from the file's directory, which the head must not move.
    refuseLink(dirname(file));
    candidates = [ofRepository(root, file, "--config")];
  }
  for (const candidate of candidates) {
    const bytes = await readTrustedFile(repository, commit, candidate, MAX_CONFIG_BYTES);
    if (bytes === null) continue;
    const path = fromScanned(directory, root, candidate);
    return readConfig(bytes, path, parse, keyShapes);
  }
  return null;
}

function headConfig(
  request: TrustedRequest,
  trusted: LoadedConfig | null,
  root: string,
): ConfigAt | null | "unreadable" {
  const { args, io, parse, keyShapes, directory, setting } = request;
  if (args.config !== undefined && !exists(given(io, setting.cwd, args.config))) {
    // A file neither side has is a mistake in the flag, as without it.
    if (trusted === null) {
      throw new ConfigurationError(
        `The file ${quote(args.config)} cannot be read. Check the path and its permissions.`,
      );
    }
    return null;
  }
  try {
    const found = loadConfig(args, io, parse, keyShapes, directory);
    if (found === null) return null;
    // No link check: a link on the way to the scanned directory or to --config's refuses the run
    // before this, and discovery finds the file in the directory or above it.
    const file = resolve(directory, found.path);
    // Named as the ref's is, where `--config` reaches into the repository by another way.
    const inRepository = repositoryPath(root, file);
    if (inRepository === null) return found;
    return { config: found.config, path: fromScanned(directory, root, inRepository) };
  } catch (error) {
    if (error instanceof ConfigurationError || error instanceof InputFormatError) {
      return "unreadable";
    }
    throw error;
  }
}

function headBaseline(path: string, trusted: Baseline): GateChange[] {
  const change = (kind: GateChange["change"]): GateChange[] => [{ change: kind, detail: null }];
  if (!exists(path)) return change("baseline-removed");
  if (throughLink(dirname(path))) return change("baseline-unreadable");
  let head: Baseline;
  try {
    head = parseBaseline(readRegularFile(path, { maxBytes: MAX_DOCUMENT_BYTES, ownerOnly: false }));
  } catch (error) {
    if (error instanceof ConfigurationError || error instanceof InputFormatError) {
      return change("baseline-unreadable");
    }
    throw error;
  }
  return canonicalJson(head) === canonicalJson(trusted) ? [] : change("baseline-changed");
}

/** Whether the manifest depends on this package, by its own name, at the running version alone. */
function namesRunningVersion(manifest: Buffer | null): boolean {
  if (manifest === null) return false;
  let document: unknown;
  try {
    document = JSON.parse(manifest.toString("utf8"));
  } catch {
    return false;
  }
  const name = toolName();
  const ranges = DEPENDENCY_FIELDS.flatMap((field) => {
    const listed = (document as Record<string, unknown> | null)?.[field];
    const found = (listed as Record<string, unknown> | null | undefined)?.[name];
    return found === undefined ? [] : [found];
  });
  return ranges.length > 0 && ranges.every((range) => range === toolVersion());
}

/**
 * A submodule's refs are its author's to choose, so a repository that an outer one holds as a
 * submodule is no source of trust. A clone the outer one does not track is.
 */
async function refuseSubmodule(setting: GitSetting, root: string): Promise<void> {
  const outer = dirname(root) === root ? null : repositoryRoot(dirname(root));
  if (outer === null) return;
  const repository = openRepository(setting, outer);
  let held: boolean;
  try {
    held = await isSubmodule(repository, relative(outer, root).split(sep).join("/"));
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    held = true;
  }
  if (held) {
    throw new ConfigurationError(
      "The scanned directory's repository is a submodule of an outer one, or the outer one cannot be asked, so --trusted-ref does not take its refs. Check from the outer repository, or without its submodules.",
    );
  }
}

/** The files below the directory by their path in it, or null where it holds what no pack may. */
function packFiles(directory: string): Map<string, Buffer> | null {
  const files = new Map<string, Buffer>();
  let entries = 0;
  let bytes = 0;
  const walk = (at: string, below: string, depth: number): boolean => {
    for (const name of readdirSync(at)) {
      const file = join(at, name);
      const stat = lstatSync(file);
      if (++entries > MAX_PACK_ENTRIES) return false;
      if (stat.isDirectory()) {
        if (depth === MAX_PACK_DEPTH || !walk(file, `${below}${name}/`, depth + 1)) return false;
        continue;
      }
      // Refuses a link and anything that is no regular file.
      const content = readRegularBytes(file, {
        maxBytes: MAX_PACK_BYTES - bytes,
        ownerOnly: false,
      });
      bytes += content.length;
      files.set(`${below}${name}`, content);
    }
    return true;
  };
  try {
    return walk(directory, "", 1) ? files : null;
  } catch {
    return null;
  }
}

/** Whether the directory holds the ref's files, byte for byte; no blob is read and no filter run. */
async function packUnchanged(
  repository: Repository,
  commit: string,
  path: string,
  directory: string,
): Promise<boolean> {
  const tree = await listTree(repository, commit, path);
  const files = packFiles(directory);
  if (files === null || tree.length === 0 || tree.length !== files.size) return false;
  const prefix = path === "" ? "" : `${path}/`;
  return tree.every((entry) => {
    const content = entry.path.startsWith(prefix)
      ? files.get(entry.path.slice(prefix.length))
      : undefined;
    if (content === undefined || !FILE_MODES.includes(entry.mode)) return false;
    const hash = createHash(entry.id.length === 40 ? "sha1" : "sha256");
    return hash.update(`blob ${content.length}\0`).update(content).digest("hex") === entry.id;
  });
}

export async function readTrustedSources(request: TrustedRequest): Promise<TrustedSources> {
  const { args, ref, io, directory, setting } = request;
  const root = repositoryRoot(directory);
  if (root === null) {
    throw new ConfigurationError(
      "The flag --trusted-ref needs the scanned directory to be in a git repository.",
    );
  }
  refuseLink(directory);
  await refuseSubmodule(setting, root);
  const repository = openRepository(setting, root);
  // Checked out, it is its own repository, which the above refuses; else it is an empty directory.
  const below = relative(root, directory).split(sep).join("/");
  if (below !== "" && (await isSubmodule(repository, below))) {
    throw new ConfigurationError(
      "The scanned directory is a submodule of the repository, so there is nothing of it that --trusted-ref can check.",
    );
  }
  const commit = await resolveCommit(repository, ref);
  // An external pack inside the repository is the head's to change, so it is held only unchanged.
  const packChanges: GateChange[] = [];
  let externalPackHeld = false;
  if (args.rules !== undefined) {
    const rules = given(io, setting.cwd, args.rules);
    const inRepository = repositoryPath(root, rules);
    if (inRepository !== null) {
      refuseLink(rules);
      externalPackHeld = await packUnchanged(repository, commit, inRepository, rules);
      if (!externalPackHeld) {
        packChanges.push({ change: "rules-changed", detail: inRepository || "." });
      }
    }
  }
  const config = await trustedConfig(request, repository, commit);
  const headChanges = configChanges(config, headConfig(request, config, root));

  const file =
    args.baseline === undefined
      ? join(directory, BASELINE_FILE_NAME)
      : given(io, setting.cwd, args.baseline);
  const path = ofRepository(root, file, "--baseline");
  const bytes = await readTrustedFile(repository, commit, path, MAX_DOCUMENT_BYTES);
  if (bytes === null) {
    throw new UsageError(
      `No gate baseline at ${quote(path)} in the trusted ref. Create it on the trusted branch with 'nightwell check --update-baseline' and commit it.`,
    );
  }
  let baseline: Baseline;
  try {
    baseline = parseBaseline(bytes.toString("utf8"));
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    throw new ConfigFileError(
      `${error.message} Correct ${quote(path)} on the trusted branch.`,
      path,
      error.problems,
    );
  }

  let manifest: Buffer | null = null;
  try {
    manifest = await readTrustedFile(repository, commit, "package.json", MAX_MANIFEST_BYTES);
  } catch (error) {
    // A manifest that cannot be read names no version.
    if (!(error instanceof ConfigurationError)) throw error;
  }
  return {
    repository,
    commit,
    config,
    baseline,
    changes: [...headChanges, ...headBaseline(file, baseline), ...packChanges],
    externalPackHeld,
    builtInPackHeld: namesRunningVersion(manifest),
  };
}
