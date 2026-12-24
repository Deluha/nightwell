// The path aliases of `tsconfig.json` and `jsconfig.json`: `baseUrl`, `paths` and what a relative
// `extends` chain gives of them. Only files of the project are read; nothing is resolved as a module.
import {
  directoryOf,
  joinProjectPath,
  members,
  parsed,
  readJson,
  refused,
  type Parsed,
} from "./input.ts";

/** How many files one `extends` chain reads. */
export const MAX_EXTENDS = 16;
export const MAX_ALIASES = 1_000;
export const MAX_ALIAS_TARGETS = 16;

export interface Alias {
  /** The key up to its `*`, or all of it. */
  prefix: string;
  /** What follows the `*`; null for a key without one. */
  suffix: string | null;
  targets: string[];
}

export interface TsConfig {
  extends: string[];
  baseUrl: string | null;
  /** Null when the file declares none, so that those it extends stay. */
  paths: Alias[] | null;
}

/** What one configuration file and those it extends say, as project paths. */
export interface Aliases {
  baseUrl: string | null;
  paths: Alias[];
  /** The directory that the targets of `paths` are relative to. */
  pathsBase: string;
}

export type ConfigProblem = "missing" | "outside" | "limit";

function aliasesOf(value: unknown): Parsed<Alias[] | null> {
  const map = members(value);
  if (map === null) return parsed(null);
  if (map.size > MAX_ALIASES) return refused("it has too many path aliases");
  const aliases: Alias[] = [];
  for (const [key, targets] of map) {
    if (!Array.isArray(targets)) continue;
    if (targets.length > MAX_ALIAS_TARGETS) return refused("a path alias has too many targets");
    const [prefix = "", suffix, more] = key.split("*");
    if (more !== undefined) continue;
    aliases.push({
      prefix,
      suffix: suffix ?? null,
      // A target takes one `*` at most, as a key does.
      targets: (targets as unknown[]).filter(
        (target): target is string => typeof target === "string" && target.split("*").length <= 2,
      ),
    });
  }
  // The longest prefix wins, and an exact key over any pattern.
  aliases.sort(
    (a, b) =>
      Number(a.suffix !== null) - Number(b.suffix !== null) || b.prefix.length - a.prefix.length,
  );
  return parsed(aliases);
}

export function parseTsConfig(text: string): Parsed<TsConfig> {
  const document = readJson(text, { comments: true });
  if (!document.ok) return document;
  const root = members(document.value);
  if (root === null) return refused("it is not an object");
  const options = members(root.get("compilerOptions"));
  const extended = root.get("extends");
  const baseUrl = options?.get("baseUrl");
  const paths = aliasesOf(options?.get("paths"));
  if (!paths.ok) return paths;
  return parsed({
    extends: (Array.isArray(extended) ? (extended as unknown[]) : [extended]).filter(
      (one) => typeof one === "string",
    ),
    baseUrl: typeof baseUrl === "string" ? baseUrl : null,
    paths: paths.value,
  });
}

/**
 * The aliases of the file at `path`. `load` gives null for a file that is there and was not read
 * and undefined for one that is not there; `locate` gives the project file that a package specifier
 * names, or null for a package from elsewhere, whose `paths` and `baseUrl` are relative to itself
 * and so name no file of the project; `problem` is told what the chain could not follow.
 */
export function effectiveAliases(
  path: string,
  load: (path: string) => TsConfig | null | undefined,
  problem: (kind: ConfigProblem) => void,
  locate: (specifier: string) => string | null = () => null,
): Aliases {
  const result: Aliases = { baseUrl: null, paths: [], pathsBase: "" };
  const open = new Set<string>();
  let read = 0;
  const apply = (file: string): void => {
    if (open.has(file)) return;
    if (read >= MAX_EXTENDS) {
      problem("limit");
      return;
    }
    read++;
    const config = load(file);
    if (config === undefined) problem("missing");
    if (!config) return;
    open.add(file);
    const directory = directoryOf(file);
    for (const extended of config.extends) {
      // Every way to write a path, rooted ones too; anything else names a package.
      const isPath = /^(?:\.\.?(?:[\\/]|$)|[\\/]|[A-Za-z]:)/.test(extended);
      const target = isPath ? joinProjectPath(directory, extended) : locate(extended);
      if (target === null) {
        // A path with no target is rooted, leaves the root or holds what no project path may.
        if (isPath) problem("outside");
        continue;
      }
      apply(load(target) === undefined ? `${target}.json` : target);
    }
    open.delete(file);
    if (config.baseUrl !== null) result.baseUrl = joinProjectPath(directory, config.baseUrl);
    if (config.paths !== null) {
      result.paths = config.paths;
      result.pathsBase = directory;
    }
  };
  apply(path);
  if (result.baseUrl !== null) result.pathsBase = result.baseUrl;
  return result;
}
