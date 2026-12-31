// The configuration files of a scanned project: which are read, and what is missed. Their names are
// the rule pack's (R2). What is read stays in memory: no value of it is ever shown (R9).
import { compareText } from "../model/canonical.ts";
import type { CoverageStatus, InputStatus, SkipReason } from "../model/enumerations.ts";
import type { CodePack } from "../model/rule.ts";
import type { CoverageEntry } from "../model/snapshot.ts";
import type { ConfigTable } from "./config-text.ts";
import { baseName, directoryOf } from "./input.ts";
import type { Parser } from "./parse.ts";
import { breathe, Gaps, type Check, type ProjectWalk } from "./walk.ts";

export interface ConfigurationFile {
  file: string;
  root: ConfigTable;
}

export interface ProjectConfig {
  /** "not-provided" with no configuration file, "incomplete" with a gap. */
  status: InputStatus;
  /** The files that were read, in path order. */
  files: ConfigurationFile[];
  coverage: CoverageEntry[];
}

const QUERY = "project-config";

/** How many bytes of configuration files are kept, all of them together: their tables stay in memory. */
export const MAX_CONFIG_TOTAL_BYTES = 4 * 1024 * 1024;

export function isConfigFile(pack: CodePack, path: string): boolean {
  const { directory, files } = pack.project_config;
  return (
    baseName(directoryOf(path)) === directory && files.some(({ name }) => name === baseName(path))
  );
}

/**
 * Every directory of the configuration's name that holds one of the paths, at any depth below it.
 */
function candidates(pack: CodePack, paths: readonly string[]): string[] {
  const found = new Set<string>();
  for (const path of paths) {
    const segments = path.split("/");
    segments.pop();
    segments.forEach((segment, index) => {
      if (segment === pack.project_config.directory) {
        found.add(segments.slice(0, index + 1).join("/"));
      }
    });
  }
  return [...found].sort(compareText);
}

/**
 * One file for each directory: a JSON form before TOML. Two JSON forms, or a chosen file that cannot
 * be read, is a gap and no other form is read instead.
 */
export async function readProjectConfig(
  pack: CodePack,
  walk: ProjectWalk,
  parser: Parser,
  signal: AbortSignal | undefined,
  check: Check,
  /** Told each file of the configuration that was found and not read. */
  unread?: (path: string, why: SkipReason) => void,
): Promise<ProjectConfig> {
  const gaps = new Gaps();
  const files: ConfigurationFile[] = [];
  let present = false;
  let kept = 0;
  const gap = (status: CoverageStatus, reason: string, path: string): void => {
    gaps.add(QUERY, status, reason, path);
  };
  for (const directory of candidates(pack, [...walk.files, ...walk.unopened])) {
    await breathe(signal, check);
    const found = pack.project_config.files.flatMap(({ name, format }) => {
      const path = `${directory}/${name}`;
      const state = walk.find(path);
      // An ignored form is not there for the scan; tracked, it is listed as skipped.
      return state === "listed" || state === "blocked" ? [{ path, format, state }] : [];
    });
    const json = found.filter(({ format }) => format !== "toml");
    const [chosen] = json.length > 0 ? json : found;
    if (chosen === undefined) continue;
    present = true;
    // Every form that is there and is not read.
    for (const form of found) {
      if (form !== chosen || json.length > 1) unread?.(form.path, "not-read");
    }
    if (json.length > 1) {
      gap("parse-failed", "not read, two JSON forms of the configuration", directory);
      continue;
    }
    const bytes = chosen.state === "listed" ? walk.read(chosen.path) : null;
    if (bytes === null) {
      gap("partial", "a configuration file is not read", chosen.path);
      continue;
    }
    if (kept + bytes.length > MAX_CONFIG_TOTAL_BYTES) {
      unread?.(chosen.path, "not-read");
      const reason = `over ${MAX_CONFIG_TOTAL_BYTES} bytes of configuration files in the project`;
      gap("limit-exceeded", reason, chosen.path);
      continue;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      unread?.(chosen.path, "parse-failed");
      gap("parse-failed", "not read, it is not valid UTF-8", chosen.path);
      continue;
    }
    const read = await parser.parseConfig(text, chosen.format);
    if (read.ok) {
      kept += bytes.length;
      files.push({ file: chosen.path, root: read.value });
    } else {
      unread?.(chosen.path, "parse-failed");
      gap("parse-failed", `not read, ${read.reason}`, chosen.path);
    }
  }
  const coverage = gaps.entries();
  const status = coverage.length > 0 ? "incomplete" : present ? "scanned" : "not-provided";
  return { status, files, coverage };
}
