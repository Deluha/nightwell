// Reads a repository with the `git` executable: what a trusted commit holds and which files the
// working tree tracks. No shell, no inherited environment, and nothing git says is passed on (R9).
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import process from "node:process";
import type { TrackedKind } from "../codescan/scan.ts";
import { cancelled } from "../codescan/walk.ts";
import { hasControlCharacter } from "../model/config.ts";
import {
  ConfigurationError,
  DEADLINE_PASSED,
  DeadlineError,
  RuntimeError,
  UsageError,
} from "../model/errors.ts";
import { quote } from "./files.ts";

/** git is absent, or cannot do what was asked of it. */
export class GitError extends ConfigurationError {}

export const MAX_REF_LENGTH = 1000;
const TIMEOUT_MS = 60_000;
const MAX_LIST_BYTES = 64 * 1024 * 1024;
const COMMIT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
/** An abbreviated commit id, or a describe name, which ends in one. */
const COMMIT_LIKE = /^[0-9a-f]{4,39}$|-g[0-9a-f]{4,}$/i;
export const FILE_MODES: readonly string[] = ["100644", "100755"];
// Nothing is fetched, asked, locked or replaced, and a path is never a pattern.
const FIXED_ENVIRONMENT = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  // An older git does not know the line above; with no protocol allowed, it cannot fetch either.
  GIT_ALLOW_PROTOCOL: "",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
};

export interface GitSetting {
  env: Record<string, string | undefined>;
  cwd: string;
  signal?: AbortSignal | undefined;
  /** On the clock of `performance.now`. */
  deadline: number;
}

export interface Repository {
  root: string;
  run(args: readonly string[], maxBytes?: number): Promise<Buffer>;
  /** Throws once the run is cancelled or past its deadline. */
  stopped(): void;
}

/** Whether the path is the directory or below it. */
export function isInside(directory: string, path: string): boolean {
  const below = relative(directory, path);
  return below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below);
}

/**
 * The `git` of an absolute PATH entry, with the entries that may be searched: none in the repository
 * and not the working directory, where a file of the project would be taken for git.
 */
function findGit(setting: GitSetting, root: string): { git: string; path: string[] } | null {
  const name = process.platform === "win32" ? "git.exe" : "git";
  const real = (path: string): string | null => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  };
  const repository = real(root) ?? root;
  const cwd = real(setting.cwd) ?? setting.cwd;
  const foreign = (path: string): boolean =>
    !isInside(root, path) && !isInside(repository, path) && path !== setting.cwd && path !== cwd;
  const entries = (setting.env["PATH"] ?? setting.env["Path"] ?? "").split(delimiter);
  const path = entries.filter((entry) => {
    const resolved = isAbsolute(entry) ? real(entry) : null;
    return resolved !== null && foreign(entry) && foreign(resolved);
  });
  for (const entry of path) {
    const candidate = join(entry, name);
    const resolved = real(candidate);
    if (resolved === null || isInside(repository, resolved)) continue;
    try {
      if (!statSync(resolved).isFile()) continue;
      accessSync(resolved, constants.X_OK);
    } catch {
      continue;
    }
    return { git: candidate, path };
  }
  return null;
}

/** The repository whose `.git` is in `root`, named to git so that it never looks for another. */
export function openRepository(setting: GitSetting, root: string): Repository {
  const found = findGit(setting, root);
  if (found === null) {
    throw new GitError(
      "No git executable is found in the absolute directories of PATH outside the repository. Install git, or correct PATH.",
    );
  }
  const env: Record<string, string> = { ...FIXED_ENVIRONMENT, PATH: found.path.join(delimiter) };
  for (const name of ["HOME", "SystemRoot"]) {
    const value = setting.env[name];
    if (value !== undefined) env[name] = value;
  }
  // The repository's own configuration may name a program that reading the index would start.
  const where = [
    "-c",
    "core.fsmonitor=false",
    `--git-dir=${join(root, ".git")}`,
    `--work-tree=${root}`,
  ];
  const stopped = (): void => {
    cancelled(setting.signal);
    if (performance.now() >= setting.deadline) throw new DeadlineError(DEADLINE_PASSED);
  };
  return {
    root,
    stopped,
    run: (args, maxBytes = MAX_LIST_BYTES) =>
      new Promise((resolve, reject) => {
        stopped();
        const left = Math.ceil(Math.min(setting.deadline - performance.now(), TIMEOUT_MS));
        execFile(
          found.git,
          [...where, ...args],
          {
            cwd: root,
            env,
            encoding: "buffer",
            maxBuffer: maxBytes,
            timeout: left,
            windowsHide: true,
            ...(setting.signal === undefined ? {} : { signal: setting.signal }),
          },
          (error, stdout) => {
            if (error === null) {
              resolve(stdout);
              return;
            }
            try {
              stopped();
              reject(
                new GitError(
                  "git cannot read the repository. Run git there to see why, and try again.",
                ),
              );
            } catch (reason) {
              reject(
                reason instanceof Error ? reason : new RuntimeError("The scan was cancelled."),
              );
            }
          },
        );
      }),
  };
}

const text = async (repository: Repository, args: readonly string[]): Promise<string> =>
  (await repository.run(args)).toString("utf8").trim();

/**
 * git takes the first of its places that has the name, so a ref somebody else pushed can stand in
 * for the one that was meant (gitrevisions, "<refname>"). It takes a ref before an abbreviated
 * commit id and before a describe name too.
 */
async function refuseAmbiguous(repository: Repository, ref: string): Promise<void> {
  // What follows a name in a revision; no ref name holds any of it.
  const [name = ""] = ref.split(/[~^:]|@\{/);
  if (name === "" || COMMIT_ID.test(name.toLowerCase())) return;
  const places = [
    `refs/${name}`,
    `refs/tags/${name}`,
    `refs/heads/${name}`,
    `refs/remotes/${name}`,
    `refs/remotes/${name}/HEAD`,
  ];
  // A full name is taken as it stands, before any of the places.
  const full = name.startsWith("refs/") ? [name] : [];
  const args = ["for-each-ref", "--format=%(refname)", ...full, ...places];
  const refs = (await text(repository, args)).split("\n");
  if (full.some((one) => refs.includes(one))) return;
  const matches = places.filter((one) => refs.includes(one)).length;
  if (matches > 0 && COMMIT_LIKE.test(name)) {
    throw new UsageError(
      "The name given to --trusted-ref is a ref of this repository and also reads as a commit id. Give the full name of the ref, such as refs/heads/<name>, or the full commit id.",
    );
  }
  if (matches > 1) {
    throw new UsageError(
      "The name given to --trusted-ref matches more than one ref of this repository. Give the full name, such as refs/remotes/origin/main.",
    );
  }
}

/** The id of the commit the ref names now; only the id is used afterwards. */
export async function resolveCommit(repository: Repository, ref: string): Promise<string> {
  if (
    ref === "" ||
    ref.startsWith("-") ||
    ref.length > MAX_REF_LENGTH ||
    hasControlCharacter(ref)
  ) {
    throw new UsageError(
      `The flag --trusted-ref takes the name of a commit, branch or tag, of at most ${MAX_REF_LENGTH} characters, without control characters and not starting with '-'.`,
    );
  }
  await refuseAmbiguous(repository, ref);
  const missing = "The ref given to --trusted-ref names no commit of this repository.";
  let id: string;
  try {
    const args = ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`];
    id = (await text(repository, args)).split("\n").at(-1) ?? "";
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    const shallow = (await text(repository, ["rev-parse", "--is-shallow-repository"])) === "true";
    throw new GitError(
      shallow
        ? `${missing} The clone is shallow: fetch the ref first, such as with 'git fetch --depth=1 origin <branch>'.`
        : `${missing} Check its name, and that it was fetched.`,
    );
  }
  if (!COMMIT_ID.test(id)) throw new GitError(missing);
  return id;
}

/**
 * The bytes of the file at the repository path in the commit, as they were stored: no filter and no
 * conversion. Null when the commit has nothing there.
 */
export async function readTrustedFile(
  repository: Repository,
  commit: string,
  path: string,
  maxBytes: number,
): Promise<Buffer | null> {
  // Without the sizes: with them, git fails on the whole listing where a clone lacks one blob.
  const listed = await repository.run(["ls-tree", "-z", commit, "--", path]);
  for (const entry of listed.toString("utf8").split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab === -1 || entry.slice(tab + 1) !== path) continue;
    const [mode = "", , id = ""] = entry.slice(0, tab).split(" ");
    if (!FILE_MODES.includes(mode)) {
      throw new ConfigurationError(
        `The path ${quote(path)} is a link, a submodule or a directory in the trusted ref, not a file.`,
      );
    }
    let size: string;
    try {
      size = await text(repository, ["cat-file", "-s", id]);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      throw new ConfigurationError(
        `The file ${quote(path)} of the trusted ref is not in this clone, which is partial or damaged. Run 'git cat-file blob ${id}' there to fetch it, or clone without '--filter'.`,
      );
    }
    if (Number(size) > maxBytes) {
      throw new ConfigurationError(
        `The file ${quote(path)} of the trusted ref is larger than ${maxBytes} bytes.`,
      );
    }
    return repository.run(["cat-file", "blob", id], maxBytes + 1);
  }
  return null;
}

/** Whether the index of the repository holds the path as a submodule. */
export async function isSubmodule(repository: Repository, path: string): Promise<boolean> {
  const listed = await repository.run(["ls-files", "-s", "-z", "--", path]);
  return listed
    .toString("utf8")
    .split("\0")
    .some((entry) => entry.startsWith("160000 ") && entry.slice(entry.indexOf("\t") + 1) === path);
}

export interface TreeEntry {
  mode: string;
  id: string;
  path: string;
}

/** Every entry of the commit below the repository path, which is "" for the whole tree. */
export async function listTree(
  repository: Repository,
  commit: string,
  below: string,
): Promise<TreeEntry[]> {
  const only = below === "" ? [] : ["--", below];
  const listed = await repository.run(["ls-tree", "-r", "-z", commit, ...only]);
  return listed
    .toString("utf8")
    .split("\0")
    .flatMap((entry) => {
      const tab = entry.indexOf("\t");
      if (tab === -1) return [];
      const [mode = "", , id = ""] = entry.slice(0, tab).split(" ");
      return [{ mode, id, path: entry.slice(tab + 1) }];
    });
}

export interface TrackedFile {
  /** As it is listed; no two names give the same one. */
  path: string;
  /** As the file system is asked for it, which finds nothing where the name is not UTF-8. */
  name: string;
  kind: TrackedKind;
  /** The commit a submodule is at in the index. */
  commit?: string;
}

/** How many bytes the character at `at` takes; 0 where none of UTF-8 starts there. */
function characterLength(bytes: Buffer, at: number): number {
  const lead = bytes[at] as number;
  if (lead < 0x80) return 1;
  if (lead < 0xc2 || lead > 0xf4) return 0;
  const length = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  // The second byte's range shuts out overlong forms, surrogates and what is past the last one.
  const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
  const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
  for (let i = 1; i < length; i++) {
    const byte = bytes[at + i] ?? 0;
    if (byte < (i === 1 ? low : 0x80) || byte > (i === 1 ? high : 0xbf)) return 0;
  }
  return length;
}

const HEX = "0123456789abcdef";

/** The name, with each byte that is no UTF-8 written as `\\xNN`. */
function listedName(bytes: Buffer): { path: string; decoded: boolean } {
  const decoded = isUtf8(bytes);
  // A name that reads as an escaped one has its backslashes doubled too, so that it stays apart.
  if (decoded) {
    const whole = bytes.toString("utf8");
    if (!/\\x[0-9a-f]{2}/.test(whole)) return { path: whole, decoded };
  }
  // Written as bytes and decoded once: a byte takes four at most.
  const out = Buffer.allocUnsafe(bytes.length * 4);
  let size = 0;
  const put = (byte: number): void => {
    out[size++] = byte;
  };
  for (let at = 0; at < bytes.length;) {
    const length = characterLength(bytes, at);
    const byte = bytes[at] as number;
    if (length === 0) {
      put(0x5c);
      put(0x78);
      put(HEX.charCodeAt(byte >> 4));
      put(HEX.charCodeAt(byte & 15));
    } else {
      if (byte === 0x5c) put(0x5c);
      for (let i = 0; i < length; i++) put(bytes[at + i] as number);
    }
    at += length || 1;
  }
  return { path: out.toString("utf8", 0, size), decoded };
}

/** The files and submodules the index tracks below the directory; `below` is "" for the root. */
export async function trackedFiles(repository: Repository, below: string): Promise<TrackedFile[]> {
  const only = below === "" ? [] : ["--", below];
  const listed = await repository.run(["ls-files", "-s", "-z", ...only]);
  const prefix = Buffer.from(below === "" ? "" : `${below}/`);
  // A path in a conflict is listed once for each of its stages.
  const files = new Map<string, TrackedFile>();
  let start = 0;
  for (let end = listed.indexOf(0); end !== -1; end = listed.indexOf(0, start)) {
    repository.stopped();
    const entry = listed.subarray(start, end);
    start = end + 1;
    const bytes = entry.subarray(entry.indexOf("\t") + 1);
    if (!bytes.subarray(0, prefix.length).equals(prefix)) continue;
    const name = bytes.subarray(prefix.length);
    const { path, decoded } = listedName(name);
    // "<mode> <id> <stage>" stands before the tab.
    const [mode, commit = ""] = entry.subarray(0, entry.indexOf("\t")).toString().split(" ");
    const file = { path, name: name.toString("utf8") };
    files.set(
      path,
      mode === "160000"
        ? { ...file, kind: "submodule", commit }
        : { ...file, kind: decoded ? "file" : "undecodable" },
    );
  }
  return [...files.values()];
}
