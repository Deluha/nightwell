// The rules of the project's configuration files, and what their values tell the analysis. A finding
// names a file and a key; a value is compared here and never put anywhere (R9).
import { isPlainWord } from "./shown.ts";
import type { ConfigTable, ConfigValue } from "../codescan/config-text.ts";
import type { ConfigurationFile } from "../codescan/project-config.ts";
import { confidenceRank, type Confidence } from "../model/enumerations.ts";
import { configFindingId, type Finding, type Subject } from "../model/finding.ts";
import type { CodePack, ConfigKey, Matcher, Rule } from "../model/rule.ts";
import type { DeclaredHook, ProjectFacts } from "./analyze.ts";
import { capped, renderMessage } from "./run.ts";

/** The tables and values at a dotted path, `*` standing for any one key, with each path's keys. */
function at(root: ConfigTable, path: string): { keys: string[]; value: ConfigValue }[] {
  let found: { keys: string[]; value: ConfigValue }[] = [{ keys: [], value: root }];
  for (const part of path.split(".")) {
    found = found.flatMap(({ keys, value }) => {
      if (!(value instanceof Map)) return [];
      if (part === "*") {
        return [...value].map(([key, one]) => ({ keys: [...keys, key], value: one }));
      }
      const one = value.get(part);
      return one === undefined ? [] : [{ keys: [...keys, part], value: one }];
    });
  }
  return found;
}

/** A value that is read from the environment says nothing about itself. */
const isReference = (text: string): boolean => text.includes("env(");

/**
 * The uses of the values of one configuration file: none when another number of files was read.
 * A schema list is used only when every entry may be shown, as the report lists it.
 */
export function projectFacts(
  files: readonly ConfigurationFile[],
  pack: CodePack,
  refuses: (text: string) => boolean,
): ProjectFacts {
  const [one, ...others] = files;
  if (one === undefined || others.length > 0) return { hooks: [] };
  const { exposed_schemas, hooks } = pack.project_config;
  const listed = at(one.root, exposed_schemas)[0]?.value;
  const exposedSchemas =
    Array.isArray(listed) &&
    listed.every(
      (name): name is string => typeof name === "string" && !isReference(name) && !refuses(name),
    )
      ? listed
      : undefined;
  const declared = at(one.root, hooks.path).flatMap(({ value }): DeclaredHook[] => {
    if (!(value instanceof Map) || value.get("enabled") !== true) return [];
    const uri = value.get("uri");
    if (typeof uri !== "string" || isReference(uri) || !uri.startsWith(hooks.uri_prefix)) return [];
    const [schema, name, ...rest] = uri.slice(hooks.uri_prefix.length).split("/");
    return schema !== undefined && name !== undefined && rest.length === 0
      ? [{ rule: hooks.rule, schema, name }]
      : [];
  });
  return { exposedSchemas, hooks: declared };
}

/** Where one matcher holds for a key path: how surely, and which keys a `*` stands for. */
interface Holds {
  confidence: Confidence;
  variable: ReadonlySet<number>;
}

const CERTAIN: Holds = { confidence: "certain", variable: new Set() };

function keyHolds(spec: ConfigKey, keys: readonly string[], value: ConfigValue): Holds | null {
  const { path, switch: name } = typeof spec === "string" ? { path: spec, switch: null } : spec;
  const parts = path.split(".");
  if (parts.length !== keys.length) return null;
  if (parts.some((part, i) => part !== "*" && part !== keys[i])) return null;
  const variable = new Set(parts.flatMap((part, i) => (part === "*" ? [i] : [])));
  if (name === null) return { confidence: "certain", variable };
  const turned = value instanceof Map ? value.get(name) : undefined;
  if (turned === false) return null;
  return { confidence: turned === true ? "certain" : "probable", variable };
}

/** `all` is as sure as its least sure part, `any` as its surest. */
function holds(matcher: Matcher, keys: readonly string[], value: ConfigValue): Holds | null {
  if ("not" in matcher) return holds(matcher.not, keys, value) === null ? CERTAIN : null;
  if ("config-key" in matcher) return keyHolds(matcher["config-key"], keys, value);
  if (!("all" in matcher) && !("any" in matcher)) return null;
  const children = "all" in matcher ? matcher.all : matcher.any;
  const found = children.map((child) => holds(child, keys, value));
  const held = found.filter((one) => one !== null);
  if (held.length === 0 || ("all" in matcher && held.length < found.length)) return null;
  held.sort((a, b) => confidenceRank(a.confidence) - confidenceRank(b.confidence));
  const chosen = "all" in matcher ? held.at(-1) : held[0];
  return {
    confidence: chosen?.confidence ?? "probable",
    variable: new Set(held.flatMap((one) => [...one.variable])),
  };
}

const paths = (matcher: Matcher): string[] => {
  if ("all" in matcher) return matcher.all.flatMap(paths);
  if ("any" in matcher) return matcher.any.flatMap(paths);
  if (!("config-key" in matcher)) return [];
  const spec = matcher["config-key"];
  return [typeof spec === "string" ? spec : spec.path];
};

/**
 * How many findings one configuration rule makes over all files of a run: each key of a table can
 * be one, and the files a project may hold would otherwise fill the memory with them.
 */
export const MAX_CONFIG_FINDINGS = 10_000;

/**
 * The findings of one configuration rule, the first `limit` in file order, and whether there were
 * more. A key a `*` stands for is shown only when it is plain text that may be shown, else as `?`;
 * keys that are then equal are one finding, the surest of them.
 */
export function configFindings(
  rule: Rule,
  files: readonly ConfigurationFile[],
  refuses: (text: string) => boolean,
  check: (() => void) | undefined,
  limit: number,
): { findings: Finding[]; over: boolean } {
  const findings: Finding[] = [];
  let over = false;
  for (const { file, root } of files) {
    const found = new Map<string, Confidence>();
    for (const path of new Set(paths(rule.match))) {
      for (const { keys, value } of at(root, path)) {
        check?.();
        const held = holds(rule.match, keys, value);
        if (held === null) continue;
        const shown = keys
          .map((key, i) => (!held.variable.has(i) || isPlainWord(key, refuses) ? key : "?"))
          .join(".");
        const before = found.get(shown);
        if (before === undefined && findings.length + found.size >= limit) over = true;
        else if (before === undefined || confidenceRank(held.confidence) < confidenceRank(before)) {
          found.set(shown, held.confidence);
        }
      }
    }
    for (const [key, confidence] of found) findings.push(finding(rule, file, key, confidence));
    if (over) break;
  }
  return { findings, over };
}

function finding(rule: Rule, file: string, key: string, confidence: Confidence): Finding {
  const subject: Subject = {
    kind: "config-key",
    schema: null,
    name: key,
    signature: null,
    parent: file,
  };
  return {
    id: configFindingId(rule.id, file, key),
    rule_id: rule.id,
    area: rule.area,
    category: rule.category,
    severity: rule.severity,
    confidence: capped(confidence, rule.confidence),
    tie_kind: rule.tie_kind,
    target: "static",
    subject,
    location: { input: "project-config", file, key },
    evidence: { fact_source: "config-file", matched: key, path: [] },
    message: renderMessage(rule.message, subject, key),
    sources: rule.sources,
  };
}
