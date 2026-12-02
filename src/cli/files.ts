import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import process from "node:process";
import { escapeForTerminal } from "../model/canonical.ts";
import { ConfigurationError } from "../model/errors.ts";

/** A value from outside the process, quoted and encoded for the terminal (R10). */
export const quote = (text: string): string => escapeForTerminal(JSON.stringify(text));

// Absent on Windows, where the link check above stands alone.
const NO_FOLLOW = (constants as Partial<typeof constants>).O_NOFOLLOW;
const POSIX = process.platform !== "win32";
const GROUP_OR_OTHERS = 0o077;
const OWNER_ONLY_MODE = 0o600;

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
    return readFileSync(fd, "utf8");
  } catch (error) {
    throw error instanceof ConfigurationError ? error : unreadable;
  } finally {
    closeSync(fd);
  }
}

function exists(path: string): ConfigurationError {
  return new ConfigurationError(
    `The output file ${quote(path)} already exists and is not overwritten. Choose another path or remove the file.`,
  );
}

/** Fails early, before a scan, when the output path is taken or is a link. */
export function checkOutput(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  throw stat.isSymbolicLink() ? link(path) : exists(path);
}

/** Creates the file with mode 0600, never replacing a file or writing through a link. */
export function writeOutput(path: string, text: string): void {
  let fd: number;
  try {
    fd = openSync(path, "wx", OWNER_ONLY_MODE);
  } catch {
    checkOutput(path);
    throw new ConfigurationError(
      `The output file ${quote(path)} cannot be created. Check the path and its permissions.`,
    );
  }
  try {
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}
