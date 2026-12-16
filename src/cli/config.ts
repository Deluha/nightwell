import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import {
  CONFIG_FILE_NAME,
  isExpired,
  MAX_CONFIG_BYTES,
  suppressionMatches,
  type Config,
} from "../model/config.ts";
import { ConfigurationError, InputFormatError } from "../model/errors.ts";
import type { Finding } from "../model/finding.ts";
import { encodeForTerminal } from "../report/encode.ts";
import type { Arguments } from "./args.ts";
import {
  CONNECTION_STRING_PLACEHOLDER,
  containsConnectionString,
  quote,
  readRegularBytes,
} from "./files.ts";
import type { Io } from "./io.ts";

/** A configuration file or an external pack that fails its checks; the CLI words its hint apart from a snapshot's. */
export class ConfigFileError extends InputFormatError {}

export interface LoadedConfig {
  config: Config;
  /** Relative to the working directory, POSIX separators. */
  path: string;
  digest: string;
}

const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

function repositoryRoot(start: string): string | null {
  for (let dir = start; ; dir = dirname(dir)) {
    if (exists(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The configuration file nearest the working directory, looking upward and stopping at, and
 * including, the first directory that holds `.git`. With no such directory only the working
 * directory is looked in.
 */
function discover(cwd: string): string | null {
  const root = repositoryRoot(cwd);
  for (let dir = cwd; ; dir = dirname(dir)) {
    const candidate = join(dir, CONFIG_FILE_NAME);
    if (exists(candidate)) return candidate;
    if (root === null || dir === root) return null;
  }
}

/** The file `--config` names, else the one found upward; null when there is none. */
export function loadConfig(
  args: Arguments,
  io: Io,
  parse: (text: string) => Config,
): LoadedConfig | null {
  // Before `resolve` puts the working directory in front of it, where it no longer looks like one (R9).
  if (args.config !== undefined && containsConnectionString(args.config)) {
    throw new ConfigurationError(
      `The file ${CONNECTION_STRING_PLACEHOLDER} cannot be read. Check the path and its permissions.`,
    );
  }
  const cwd = resolve(io.cwd ?? process.cwd());
  const file = args.config === undefined ? discover(cwd) : resolve(cwd, args.config);
  if (file === null) return null;
  const bytes = readRegularBytes(file, { maxBytes: MAX_CONFIG_BYTES, ownerOnly: false });
  const path = relative(cwd, file).split(sep).join("/");
  let config: Config;
  try {
    config = parse(bytes.toString("utf8"));
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    throw new ConfigFileError(`${error.message} Correct ${quote(path)}.`, path, error.problems);
  }
  if (config.label !== undefined && containsConnectionString(config.label)) {
    throw new ConfigurationError(
      `The configuration key label does not take a connection string. Correct ${quote(path)}.`,
    );
  }
  const refuse = (entry: string, index: number): ConfigurationError =>
    new ConfigurationError(
      `The reason of ${entry} ${index} does not take a connection string. Correct ${quote(path)}.`,
    );
  (config.rules_off ?? []).forEach((entry, i) => {
    if (containsConnectionString(entry.reason)) throw refuse("rules_off entry", i);
  });
  (config.suppressions ?? []).forEach((entry, i) => {
    if (containsConnectionString(entry.reason)) throw refuse("suppression", i);
  });
  return {
    config,
    path,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  };
}

/** A flag wins over the file. */
export function withConfig(args: Arguments, config: Config): Arguments {
  return {
    ...args,
    label: args.label ?? config.label ?? null,
    exposedSchemas: args.exposedSchemas ?? config.exposed_schemas,
    format: args.format ?? config.format,
  };
}

/** The analysis day, UTC. */
export const today = (io: Io): string => (io.now?.() ?? new Date()).toISOString().slice(0, 10);

/**
 * One line for each suppression that matches no finding, and one for each expired suppression whose
 * finding no unexpired suppression covers, saying that finding counts again.
 */
export function configWarnings(
  config: Config,
  findings: readonly Finding[],
  day: string,
): string[] {
  const suppressions = config.suppressions ?? [];
  return suppressions.flatMap((suppression, index) => {
    const name = `suppression ${index} (${"id" in suppression ? `id ${suppression.id}` : `rule ${suppression.rule}`})`;
    if (!findings.some((finding) => suppressionMatches(suppression, finding))) {
      return [`nightwell: warning: ${encodeForTerminal(name)} matches no finding.\n`];
    }
    if (!isExpired(suppression, day)) return [];
    const uncovered = findings.some(
      (finding) =>
        suppressionMatches(suppression, finding) &&
        !suppressions.some((other) => !isExpired(other, day) && suppressionMatches(other, finding)),
    );
    if (!uncovered) return [];
    return [
      `nightwell: warning: ${encodeForTerminal(name)} expired on ${encodeForTerminal(suppression.expires ?? "")}; its finding counts again.\n`,
    ];
  });
}
