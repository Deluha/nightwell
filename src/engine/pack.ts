import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareText } from "../model/canonical.ts";
import { InputFormatError } from "../model/errors.ts";
import type {
  ConnectionRules,
  Matcher,
  PackManifest,
  Rule,
  RuleFile,
  RulePack,
} from "../model/rule.ts";
import { VERSION_PATTERN } from "../model/rule.ts";
import { INVENTORY_DIRECTORY, type PlatformInventory } from "../model/inventory.ts";
import { validateDocument } from "../model/validate.ts";
import { MAX_YAML_BYTES, MAX_YAML_SIZE_TEXT, parseYaml } from "./yaml.ts";

export const MAX_MATCHER_DEPTH = 8;
export const MESSAGE_PLACEHOLDERS = ["subject", "matched", "schema"] as const;
const MANIFEST_FILE = "manifest.yaml";
const BUILT_IN_PACK = new URL("../../packs/", import.meta.url);
const DATABASE_ONLY_KINDS: readonly string[] = ["subject-kind", "exposed-schema"];

const versionPattern = new RegExp(VERSION_PATTERN);

function fail(file: string, problem: string, rule?: string): never {
  const where = rule === undefined ? "" : ` rule ${JSON.stringify(rule)}:`;
  throw new InputFormatError(`${JSON.stringify(file)}:${where} ${problem}.`, file, [problem]);
}

/** The largest inventory file read; an inventory of the platform's schemas is far below it. */
const MAX_INVENTORY_BYTES = 4 * 1024 * 1024;
const MAX_INVENTORY_SIZE_TEXT = "4 MiB";

function inside(file: string, extension: string): string[] {
  const parts = file.split("/");
  const bad =
    file === "" ||
    file.includes("\0") ||
    file.includes("\\") ||
    file.startsWith("/") ||
    /^[A-Za-z]:/.test(file) ||
    parts.some((part) => part === "" || part === "." || part === "..");
  if (bad) fail(file, "the path must be relative and stay inside the pack directory");
  if (!file.endsWith(extension)) fail(file, `the file must end in ${extension}`);
  return parts;
}

// Every part of the path, not only the last, must be a real directory or file.
function readPackFile(
  root: string,
  file: string,
  kind = { extension: ".yaml", maxBytes: MAX_YAML_BYTES, maxText: MAX_YAML_SIZE_TEXT },
): string {
  const parts = inside(file, kind.extension);
  let path = root;
  parts.forEach((part, index) => {
    path = join(path, part);
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      return fail(file, "the file cannot be read");
    }
    if (stat.isSymbolicLink()) fail(file, "a symbolic link is not followed");
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) {
      fail(file, "the path must be a regular file");
    }
    if (index === parts.length - 1 && stat.size > kind.maxBytes) {
      fail(file, `the file is over ${kind.maxText}`);
    }
  });
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch {
    return fail(file, "the file cannot be read as UTF-8 text");
  }
}

function load(root: string, file: string, schema: "pack-manifest" | "rule-file"): unknown {
  const document = parseYaml(readPackFile(root, file), file);
  const problems = validateDocument(schema, document);
  if (problems.length > 0) {
    throw new InputFormatError(
      `${JSON.stringify(file)} does not match the ${schema} schema.`,
      file,
      problems,
    );
  }
  return document;
}

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(BigInt);
  const right = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0n) - (right[i] ?? 0n);
    if (difference !== 0n) return difference < 0n ? -1 : 1;
  }
  return 0;
}

function matcherDepth(matcher: Matcher): number {
  if ("all" in matcher || "any" in matcher) {
    const children = "all" in matcher ? matcher.all : matcher.any;
    return 1 + Math.max(...children.map(matcherDepth));
  }
  return "not" in matcher ? 1 + matcherDepth(matcher.not) : 1;
}

/** The matchers that test one fact, under every `all`, `any` and `not`. */
function leaves(matcher: Matcher): Matcher[] {
  if ("all" in matcher) return matcher.all.flatMap(leaves);
  if ("any" in matcher) return matcher.any.flatMap(leaves);
  if ("not" in matcher) return leaves(matcher.not);
  return [matcher];
}

const kindsIn = (matcher: Matcher): string[] =>
  leaves(matcher).flatMap((leaf) => Object.keys(leaf));

const listOf = (value: string | string[]): string[] => (Array.isArray(value) ? value : [value]);

/** What the collector needs from a pack: the values to keep, the roles to ask about, the settings to read. */
export function collectorInputs(pack: RulePack): {
  keptStrings: { exact: string[]; prefix: string[] };
  roleNames: string[];
  keptSettingValues: string[];
  connection: ConnectionRules;
} {
  const matchers = pack.rules.flatMap((rule) =>
    [rule.match, rule.applies_when].flatMap((m) => (m === undefined ? [] : leaves(m))),
  );
  const exact: string[] = [];
  const prefix: string[] = [];
  const roleNames: string[] = [];
  for (const matcher of matchers) {
    if ("reads-setting" in matcher) {
      const spec = matcher["reads-setting"];
      if ("exact" in spec) exact.push(...listOf(spec.exact));
      if ("prefix" in spec) prefix.push(...listOf(spec.prefix));
    }
    if ("privilege" in matcher && "exact" in matcher.privilege.role) {
      roleNames.push(...listOf(matcher.privilege.role.exact));
    }
  }
  const unique = (values: string[]): string[] => [...new Set(values)].sort();
  return {
    keptStrings: { exact: unique(exact), prefix: unique(prefix) },
    roleNames: unique(roleNames),
    keptSettingValues: [pack.manifest.platform.exposed_schemas_setting],
    connection: pack.manifest.platform.connection,
  };
}

function checkRule(rule: Rule, file: string, manifest: PackManifest): void {
  const here = (problem: string): never => fail(file, problem, rule.id);
  if (!manifest.changelog.some((entry) => entry.version === rule.since)) {
    here("since is not a version in the changelog");
  }
  if (compareVersions(rule.since, manifest.pack_version) > 0) {
    here("since is later than the pack version");
  }
  if (manifest.changelog.some((entry) => entry.retired.some((r) => r.id === rule.id))) {
    here("the id is retired and is never reused");
  }
  const uses = rule.applies_when === undefined ? [] : kindsIn(rule.applies_when);
  const wrong = uses.find((kind) => DATABASE_ONLY_KINDS.includes(kind));
  if (wrong !== undefined) here(`applies_when cannot use ${wrong}`);
  for (const matcher of [rule.match, rule.applies_when]) {
    if (matcher === undefined) continue;
    if (leaves(matcher).some((leaf) => "privilege" in leaf && !("exact" in leaf.privilege.role))) {
      here("a privilege matcher names its roles with exact values");
    }
    if (matcherDepth(matcher) > MAX_MATCHER_DEPTH) {
      here(`a matcher nests deeper than ${MAX_MATCHER_DEPTH} levels`);
    }
  }
  for (const [, name] of rule.message.matchAll(/\{([^{}]*)\}/g)) {
    if (!(MESSAGE_PLACEHOLDERS as readonly string[]).includes(name ?? ""))
      here("the message uses an unknown placeholder");
  }
}

function checkManifest(manifest: PackManifest): void {
  for (const version of [manifest.pack_version, ...manifest.changelog.map((e) => e.version)]) {
    if (!versionPattern.test(version)) fail(MANIFEST_FILE, "a version must be three numbers");
  }
  const { managed_schemas, tooling_schemas } = manifest.platform;
  if (tooling_schemas.some((name) => !managed_schemas.includes(name))) {
    fail(MANIFEST_FILE, "a tooling schema must also be a managed schema");
  }
}

/** The rules of a pack directory, sorted by id; the built-in pack when no directory is given. */
export function loadRulePack(dir: URL = BUILT_IN_PACK): RulePack {
  const root = fileURLToPath(dir);
  const read = load(root, MANIFEST_FILE, "pack-manifest") as PackManifest;
  checkManifest(read);
  // Tooling schemas: built-in list only, kept to the schemas this pack manages (R10).
  const builtIn = load(
    fileURLToPath(BUILT_IN_PACK),
    MANIFEST_FILE,
    "pack-manifest",
  ) as PackManifest;
  const manifest: PackManifest = {
    ...read,
    platform: {
      ...read.platform,
      tooling_schemas: builtIn.platform.tooling_schemas.filter((name) =>
        read.platform.managed_schemas.includes(name),
      ),
    },
  };

  const added = new Map<string, number>();
  for (const entry of manifest.changelog) {
    for (const id of entry.added) added.set(id, (added.get(id) ?? 0) + 1);
  }

  const owner = new Map<string, string>();
  const rules: Rule[] = [];
  for (const file of manifest.files) {
    for (const rule of (load(root, file, "rule-file") as RuleFile).rules) {
      if (owner.has(rule.id))
        fail(file, `the id is also defined in ${owner.get(rule.id) ?? ""}`, rule.id);
      owner.set(rule.id, file);
      const times = added.get(rule.id) ?? 0;
      if (times !== 1) {
        fail(file, `the id is in ${times} changelog added lists, not exactly one`, rule.id);
      }
      checkRule(rule, file, manifest);
      rules.push(rule);
    }
  }
  return {
    manifest,
    rules: rules.sort((a, b) => compareText(a.id, b.id)),
    // Always the built-in directory: a pack a caller supplies carries rules only and cannot change
    // what is skipped as platform (R10).
    inventories: loadInventories().map(({ inventory }) => inventory),
  };
}

/**
 * The platform inventories of a pack directory, sorted by file name; none when the directory has no
 * `inventory/` folder. Each file is validated against the inventory schema.
 */
export function loadInventories(dir: URL = BUILT_IN_PACK): {
  file: string;
  inventory: PlatformInventory;
}[] {
  const root = fileURLToPath(dir);
  let names: string[];
  try {
    names = readdirSync(join(root, INVENTORY_DIRECTORY));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return fail(INVENTORY_DIRECTORY, "the folder cannot be listed");
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .sort(compareText)
    .map((name) => {
      const file = `${INVENTORY_DIRECTORY}/${name}`;
      let document: unknown;
      try {
        document = JSON.parse(
          readPackFile(root, file, {
            extension: ".json",
            maxBytes: MAX_INVENTORY_BYTES,
            maxText: MAX_INVENTORY_SIZE_TEXT,
          }),
        );
      } catch (error) {
        if (error instanceof InputFormatError) throw error;
        return fail(file, "the file is not valid JSON");
      }
      const problems = validateDocument("inventory", document);
      if (problems.length > 0) {
        throw new InputFormatError(
          `${JSON.stringify(file)} does not match the inventory schema.`,
          file,
          problems,
        );
      }
      return { file, inventory: document as PlatformInventory };
    });
}
