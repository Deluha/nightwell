import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { ConfigurationError } from "../model/errors.ts";
import {
  CONNECTION_STRING_START,
  containsConnectionString,
  isConnectionString,
} from "../model/secrets.ts";
import { encodeForTerminal } from "../report/encode.ts";

export const CONNECTION_STRING_PLACEHOLDER = "<a connection string>";
export { CONNECTION_STRING_START, containsConnectionString, isConnectionString };

/**
 * A value from outside the process, quoted and encoded for the terminal (R10). A connection string,
 * which a person may have typed in the wrong place, is never echoed (R9), at the start of the value
 * or behind a prefix such as `./`.
 */
export const quote = (text: string): string =>
  containsConnectionString(text)
    ? CONNECTION_STRING_PLACEHOLDER
    : `"${encodeForTerminal(text).replaceAll('"', '\\"')}"`;

// Absent on Windows, where the link check above stands alone.
const NO_FOLLOW = (constants as Partial<typeof constants>).O_NOFOLLOW;
const POSIX = process.platform !== "win32";
const GROUP_OR_OTHERS = 0o077;
const OWNER_ONLY_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

export interface ReadLimits {
  maxBytes: number;
  /** On POSIX the file must not be readable or writable by group or others. */
  ownerOnly: boolean;
}

function link(path: string): ConfigurationError {
  return new ConfigurationError(
    `The path ${quote(path)} is a symbolic link, which nightwell does not follow. Give the path of the file itself.`,
  );
}

/** Reads a regular file; a link is never followed. */
export function readRegularFile(path: string, limits: ReadLimits): string {
  return readRegularBytes(path, limits).toString("utf8");
}

/** The bytes of `readRegularFile`, for a caller that digests them. */
export function readRegularBytes(path: string, limits: ReadLimits): Buffer {
  const unreadable = new ConfigurationError(
    `The file ${quote(path)} cannot be read. Check the path and its permissions.`,
  );
  let fd: number;
  try {
    if (lstatSync(path).isSymbolicLink()) throw link(path);
    fd = openSync(path, constants.O_RDONLY | (NO_FOLLOW ?? 0));
  } catch (error) {
    throw error instanceof ConfigurationError ? error : unreadable;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new ConfigurationError(
        `The path ${quote(path)} is not a regular file. Give the path of a file.`,
      );
    }
    if (limits.ownerOnly && POSIX && (stat.mode & GROUP_OR_OTHERS) !== 0) {
      throw new ConfigurationError(
        `The file ${quote(path)} can be read or written by other users. Run 'chmod 600 ${quote(path)}' and try again.`,
      );
    }
    if (stat.size > limits.maxBytes) {
      throw new ConfigurationError(
        `The file ${quote(path)} is larger than ${limits.maxBytes} bytes.`,
      );
    }
    return readFileSync(fd);
  } catch (error) {
    throw error instanceof ConfigurationError ? error : unreadable;
  } finally {
    closeSync(fd);
  }
}

function exists(path: string): ConfigurationError {
  return new ConfigurationError(
    `The output file ${quote(path)} already exists and is not overwritten. Choose another path, remove the file or use --force.`,
  );
}

function notCreated(path: string): ConfigurationError {
  return new ConfigurationError(
    `The output file ${quote(path)} cannot be created. Check the path and its permissions.`,
  );
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Fails early, before a scan, when the output path has no directory, is taken or is a link. With
 * `force` only a regular file may be taken; a link is never replaced or followed.
 */
export function checkOutput(path: string, force: boolean): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    // Nothing is there; a file can be made only in a directory that is.
    if (!isDirectory(dirname(path))) throw notCreated(path);
    return;
  }
  if (stat.isSymbolicLink()) throw link(path);
  if (force && stat.isFile()) return;
  throw force
    ? new ConfigurationError(
        `The path ${quote(path)} is not a regular file. Give the path of a file.`,
      )
    : exists(path);
}

/** A new file in the target's directory, mode 0600, renamed over the target. */
function replace(path: string, text: string): void {
  const temporary = join(dirname(path), `.nightwell-${randomBytes(8).toString("hex")}.tmp`);
  try {
    const fd = openSync(temporary, "wx", OWNER_ONLY_MODE);
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    checkOutput(path, true);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error instanceof ConfigurationError ? error : notCreated(path);
  }
}

/**
 * Writes the file with mode 0600, never through a link. An existing file is replaced, atomically, only
 * with `force`.
 */
export function writeOutput(path: string, text: string, force: boolean): void {
  if (force) {
    replace(path, text);
    return;
  }
  let fd: number;
  try {
    fd = openSync(path, "wx", OWNER_ONLY_MODE);
  } catch {
    checkOutput(path, false);
    throw notCreated(path);
  }
  try {
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

function notDirectory(path: string): ConfigurationError {
  return new ConfigurationError(
    `The path ${quote(path)} is not a directory. Give the path of a directory.`,
  );
}

/** The directory's entries, or null when there is nothing at the path. A link is refused. */
function entries(path: string): string[] | null {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) throw link(path);
  if (!stat.isDirectory()) throw notDirectory(path);
  try {
    return readdirSync(path);
  } catch {
    throw new ConfigurationError(
      `The directory ${quote(path)} cannot be read. Check the path and its permissions.`,
    );
  }
}

/** Checks every file a run could write into the directory, which need not exist yet. */
export function checkOutputDirectory(path: string, names: readonly string[], force: boolean): void {
  if (entries(path) === null) return;
  for (const name of names) checkOutput(join(path, name), force);
}

/**
 * Writes the files into the directory in the given order, each as `writeOutput` does, creating the
 * directory with mode 0700 when it is absent. Nothing is written when a file is taken without
 * `force`, or when the directory holds a file `isOwn` claims that this run does not write.
 */
export function writeOutputDirectory(
  path: string,
  files: readonly { name: string; text: string }[],
  isOwn: (name: string) => boolean,
  force: boolean,
): void {
  if (entries(path) === null) {
    try {
      mkdirSync(path, { mode: DIRECTORY_MODE });
    } catch {
      throw new ConfigurationError(
        `The directory ${quote(path)} cannot be created. Check that its parent exists.`,
      );
    }
  }
  const written = new Set(files.map(({ name }) => name));
  const stale = (entries(path) ?? []).filter((name) => isOwn(name) && !written.has(name)).sort();
  for (const { name } of files) checkOutput(join(path, name), force);
  const [first] = stale;
  if (first !== undefined) {
    const more = stale.length > 1 ? ` and ${stale.length - 1} more like it` : "";
    throw new ConfigurationError(
      `The directory ${quote(path)} holds ${quote(first)}${more}, which this run does not write. Remove what an earlier run left, or choose another directory.`,
    );
  }
  for (const { name, text } of files) writeOutput(join(path, name), text, force);
}
