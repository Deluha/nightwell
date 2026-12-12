import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { ConfigurationError } from "../model/errors.ts";
import { encodeForTerminal } from "../report/encode.ts";

// The one home of the PostgreSQL URL scheme, `postgres:` or `postgresql:`.
const SCHEME = "postgres(?:ql)?:";
export const CONNECTION_STRING_START = new RegExp(`^${SCHEME}//`, "i");
const SCHEME_PREFIX = new RegExp(`^${SCHEME}`, "i");
// A scheme word that prose uses on its own, as in "Postgres: ok" or "Postgres:15.4,": a version of at most
// three parts, so a four-part host such as "postgresql:10.0.0.5" is not one.
const SCHEME_IN_PROSE = new RegExp(`^${SCHEME}(?:\\d+(?:\\.\\d+){0,2}[.,;:)]?)?$`, "i");
// The keyword/value form of a connection string: `host=h user=u password=p`, `sslpassword=p` too.
const KEYWORD_PASSWORD = /password\s*=/i;
// In free prose: a PostgreSQL URL, a PostgreSQL scheme with a user name ("(postgresql:u@h/d)"), or any
// URL with a user name before the host. No word boundary in front: one glued to a word still counts.
const POSTGRES_IN_TEXT = new RegExp(`${SCHEME}(?://|\\S*@)`, "i");
const CREDENTIAL_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@/i;
export const CONNECTION_STRING_PLACEHOLDER = "<a connection string>";

/**
 * True for text that starts like a PostgreSQL URL, carries a password in the keyword/value form, or is
 * any URL with a user name or password.
 */
export function isConnectionString(text: string): boolean {
  const trimmed = text.trim();
  if (SCHEME_PREFIX.test(trimmed)) return true;
  if (KEYWORD_PASSWORD.test(trimmed)) return true;
  try {
    const url = new URL(trimmed);
    return url.username !== "" || url.password !== "";
  } catch {
    return false;
  }
}

/**
 * True when free text, such as a label or a reason, has a whitespace-separated word that is a connection
 * string (`isConnectionString`), other than a scheme word prose uses such as "Postgres:15", or holds one
 * anywhere in it: a PostgreSQL URL, a PostgreSQL scheme with a user name, a `password=` pair, or a URL
 * with a user name.
 */
export function containsConnectionString(text: string): boolean {
  return (
    // A word that is a connection string, such as "https:/u@h" or "postgresql:host/db".
    text
      .trim()
      .split(/\s+/)
      .some((token) => !SCHEME_IN_PROSE.test(token) && isConnectionString(token)) ||
    POSTGRES_IN_TEXT.test(text) ||
    KEYWORD_PASSWORD.test(text) ||
    CREDENTIAL_URL.test(text)
  );
}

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

/**
 * Fails early, before a scan, when the output path is taken or is a link. With `force` only a regular
 * file may be taken; a link is never replaced or followed.
 */
export function checkOutput(path: string, force: boolean): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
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
