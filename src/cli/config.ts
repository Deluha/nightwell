import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import {
  CONFIG_FILE_NAME,
  isExpired,
  MAX_CONFIG_BYTES,
  suppressionMatches,
  suppressionName,
  type Config,
  type Suppression,
} from "../model/config.ts";
import { mayBeShown } from "../engine/shown.ts";
import { ConfigurationError, InputFormatError } from "../model/errors.ts";
import type { Finding } from "../model/finding.ts";
import { unescapedProblem } from "../model/validate.ts";
import { ruleInput } from "../model/rule.ts";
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
  /** Relative to the scanned directory, POSIX separators. */
  path: string;
  digest: string;
}

export const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

export function repositoryRoot(start: string): string | null {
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

/** Refuses the file where text of it that a report shows may not be; the value is not echoed. */
function assertShowable(config: Config, path: string, keyShapes: readonly string[]): void {
  const texts: [string, string | undefined][] = [
    ["The configuration key label", config.label],
    ...(config.exposed_schemas ?? []).map((name, i): [string, string] => [
      `The exposed schema ${i}`,
      name,
    ]),
    ...(config.rules_off ?? []).map(({ reason }, i): [string, string] => [
      `The reason of rules_off entry ${i}`,
      reason,
    ]),
    ...(config.suppressions ?? []).map(({ reason }, i): [string, string] => [
      `The reason of suppression ${i}`,
      reason,
    ]),
  ];
  for (const [what, text] of texts) {
    if (text === undefined || mayBeShown(text, keyShapes)) continue;
    const kind = containsConnectionString(text) ? "a connection string" : "a key";
    throw new ConfigurationError(`${what} does not take ${kind}. Correct ${quote(path)}.`);
  }
}

/**
 * A problem is judged as written, with its pointer escaping undone, and by the key it quotes alone: a
 * quote before a URL hides it from the detector.
 */
function problemMayBeShown(problem: string, keyShapes: readonly string[]): boolean {
  const unescaped = unescapedProblem(problem);
  // A URL parser drops tabs and line breaks, which the detector takes for the end of a URL.
  if (unescaped === null || /\p{Cc}/u.test(problem)) return false;
  const key = /"(.*)"/s.exec(unescaped)?.[1] ?? "";
  return [problem, unescaped, key].every((text) => mayBeShown(text, keyShapes));
}

/**
 * The file `--config` names, else the one found upward from the scanned directory; null when there is
 * none. The scanned directory is the working directory unless `directory` names another.
 */
export function loadConfig(
  args: Arguments,
  io: Io,
  parse: (text: string) => Config,
  keyShapes: readonly string[],
  directory = ".",
): LoadedConfig | null {
  // Before `resolve` puts the working directory in front of it, where it no longer looks like one (R9).
  if (args.config !== undefined && containsConnectionString(args.config)) {
    throw new ConfigurationError(
      `The file ${CONNECTION_STRING_PLACEHOLDER} cannot be read. Check the path and its permissions.`,
    );
  }
  const cwd = resolve(io.cwd ?? process.cwd());
  const from = resolve(cwd, directory);
  const file = args.config === undefined ? discover(from) : resolve(cwd, args.config);
  if (file === null) return null;
  const bytes = readRegularBytes(file, { maxBytes: MAX_CONFIG_BYTES, ownerOnly: false });
  return readConfig(bytes, relative(from, file).split(sep).join("/"), parse, keyShapes);
}

/** The configuration the bytes hold; `path` is what the file is called. */
export function readConfig(
  bytes: Buffer,
  path: string,
  parse: (text: string) => Config,
  keyShapes: readonly string[],
): LoadedConfig {
  let config: Config;
  try {
    config = parse(bytes.toString("utf8"));
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    // A problem names a key of the file, which is text like any other (R9).
    const problems = error.problems.map((problem) =>
      problemMayBeShown(problem, keyShapes) ? problem : "a problem whose text cannot be shown",
    );
    throw new ConfigFileError(`${error.message} Correct ${quote(path)}.`, path, problems);
  }
  assertShowable(config, path, keyShapes);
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
 * Whether the suppression matches no finding and the scan could have found one. With no database,
 * only a suppression of a code rule can be said to match none. A suppression of a config rule can be
 * said to match none only when the project configuration was scanned.
 */
function matchesNothing(
  suppression: Suppression,
  findings: readonly Finding[],
  databaseRead: boolean,
  projectConfigScanned: boolean,
): boolean {
  if (findings.some((finding) => suppressionMatches(suppression, finding))) return false;
  const input = "rule" in suppression ? ruleInput(suppression.rule) : null;
  return input === "config" ? projectConfigScanned : databaseRead || input === "code";
}

/** The names of the suppressions that match no finding. */
export function staleSuppressions(
  config: Config,
  findings: readonly Finding[],
  databaseRead: boolean,
  projectConfigScanned: boolean,
): string[] {
  return (config.suppressions ?? []).flatMap((suppression, index) =>
    matchesNothing(suppression, findings, databaseRead, projectConfigScanned)
      ? [suppressionName(suppression, index)]
      : [],
  );
}

/**
 * One line for each suppression that matches no finding, and one for each expired suppression whose
 * finding no unexpired suppression and no inline directive covers, saying that finding counts again.
 */
export function configWarnings(
  config: Config,
  findings: readonly Finding[],
  day: string,
  databaseRead = true,
  projectConfigScanned = false,
): string[] {
  const suppressions = config.suppressions ?? [];
  return suppressions.flatMap((suppression, index) => {
    const name = suppressionName(suppression, index);
    if (!findings.some((finding) => suppressionMatches(suppression, finding))) {
      if (!matchesNothing(suppression, findings, databaseRead, projectConfigScanned)) return [];
      return [`nightwell: warning: ${encodeForTerminal(name)} matches no finding.\n`];
    }
    if (!isExpired(suppression, day)) return [];
    const uncovered = findings.some(
      (finding) =>
        suppressionMatches(suppression, finding) &&
        finding.suppression?.by !== "inline" &&
        !suppressions.some((other) => !isExpired(other, day) && suppressionMatches(other, finding)),
    );
    if (!uncovered) return [];
    return [
      `nightwell: warning: ${encodeForTerminal(name)} expired on ${encodeForTerminal(suppression.expires ?? "")}; its finding counts again.\n`,
    ];
  });
}
