import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareText } from "../model/canonical.ts";
import { InputFormatError } from "../model/errors.ts";
import type {
  CodePack,
  ConnectionRules,
  ExternalPackInfo,
  ExternalPackManifest,
  Matcher,
  PackManifest,
  Rule,
  RuleFile,
  RulePack,
} from "../model/rule.ts";
import {
  BUILT_IN_PACK_NAME,
  MAX_EXTERNAL_FILES,
  PACK_FORMAT_VERSIONS,
  ruleInput,
  VERSION_PATTERN,
  type RuleInput,
} from "../model/rule.ts";
import { MATCHER_KINDS } from "../model/enumerations.ts";
import { INVENTORY_DIRECTORY, type PlatformInventory } from "../model/inventory.ts";
import { validateDocument } from "../model/validate.ts";
import { MAX_YAML_BYTES, MAX_YAML_SIZE_TEXT, parseYaml } from "./yaml.ts";

export const MAX_MATCHER_DEPTH = 8;
export const MESSAGE_PLACEHOLDERS = ["subject", "matched", "schema"] as const;
const MANIFEST_FILE = "manifest.yaml";
const CODE_FILE = "code.yaml";
const BUILT_IN_PACK = new URL("../../packs/", import.meta.url);
const DATABASE_ONLY_KINDS: readonly string[] = ["subject-kind", "exposed-schema"];
const CODE_KINDS: readonly string[] = [
  "sdk-factory",
  "sdk-call",
  "sdk-argument",
  "imports-package",
  "environment-name",
  "url-literal",
  "request-header",
  "literal-prefix",
  "project-path",
  "declares-type",
];
const CONFIG_KINDS: readonly string[] = ["config-key"];
const INPUT_KINDS: Readonly<Record<RuleInput, readonly string[]>> = {
  db: MATCHER_KINDS.filter((kind) => ![...CODE_KINDS, ...CONFIG_KINDS].includes(kind)),
  code: CODE_KINDS,
  config: CONFIG_KINDS,
};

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
export function readPackFile(
  root: string,
  file: string,
  kind = { extension: ".yaml", maxBytes: MAX_YAML_BYTES, maxText: MAX_YAML_SIZE_TEXT },
): Buffer {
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
    return readFileSync(path);
  } catch {
    return fail(file, "the file cannot be read");
  }
}

export function decode(file: string, bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail(file, "the file cannot be read as UTF-8 text");
  }
}

/** One file of a pack as it was read, kept for the pack's digest. */
interface PackPart {
  path: string;
  bytes: Uint8Array;
}

/**
 * `sha256:` and the hex digest over the parts in order, each framed as its path's byte length, the
 * path, its content's byte length and the content, so no two sets of files share a digest by how
 * their bytes happen to join.
 */
export function packDigest(parts: readonly PackPart[]): string {
  const hash = createHash("sha256");
  for (const { path, bytes } of parts) {
    const name = Buffer.from(path, "utf8");
    hash.update(`${name.length}:`).update(name).update(`${bytes.length}:`).update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}

function load(
  root: string,
  file: string,
  schema: "pack-manifest" | "external-pack-manifest" | "rule-file" | "code-pack",
  seen: PackPart[],
): unknown {
  const bytes = readPackFile(root, file);
  seen.push({ path: file, bytes });
  const document = parseYaml(decode(file, bytes), file);
  if (schema === "pack-manifest" || schema === "external-pack-manifest") {
    checkPackFormat(document, file);
  }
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

// Before the schema: a pack of another format also differs in shape, which would hide the reason.
// Only a whole number is repeated back; anything else is left to the schema (R10).
function checkPackFormat(document: unknown, file: string): void {
  const format = (document as { pack_format_version?: unknown } | null)?.pack_format_version;
  if (typeof format !== "number" || !Number.isInteger(format)) return;
  if ((PACK_FORMAT_VERSIONS as readonly number[]).includes(format)) return;
  fail(
    file,
    `the pack_format_version is ${format} and this Nightwell reads format ${PACK_FORMAT_VERSIONS.join(", ")}; update Nightwell or the pack`,
  );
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
export function leaves(matcher: Matcher): Matcher[] {
  if ("all" in matcher) return matcher.all.flatMap(leaves);
  if ("any" in matcher) return matcher.any.flatMap(leaves);
  if ("not" in matcher) return leaves(matcher.not);
  return [matcher];
}

const kindsIn = (matcher: Matcher): string[] =>
  leaves(matcher).flatMap((leaf) => Object.keys(leaf));

export const listOf = (value: string | string[]): string[] =>
  Array.isArray(value) ? value : [value];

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

/** The checks of a rule that need no changelog: matchers, depth, placeholders, self-hosted wording. */
function checkRule(rule: Rule, file: string): void {
  const here = (problem: string): never => fail(file, problem, rule.id);
  const input = ruleInput(rule.id);
  const foreign = kindsIn(rule.match).find((kind) => !INPUT_KINDS[input].includes(kind));
  if (foreign !== undefined) here(`a ${input} rule cannot use ${foreign}`);
  if (input !== "db" && (rule.applies_when !== undefined || rule.self_hosted !== undefined)) {
    here(`a ${input} rule takes neither applies_when nor self_hosted`);
  }
  if (
    rule.applies_when !== undefined &&
    kindsIn(rule.applies_when).some((k) => !INPUT_KINDS.db.includes(k))
  ) {
    here("applies_when tests the database");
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
  for (const message of [rule.message, rule.self_hosted?.message]) {
    for (const [, name] of (message ?? "").matchAll(/\{([^{}]*)\}/g)) {
      if (!(MESSAGE_PLACEHOLDERS as readonly string[]).includes(name ?? ""))
        here("the message uses an unknown placeholder");
    }
  }
}

/** The checks against the pack's own changelog; an external pack has none (it keeps no changelog). */
function checkRelease(rule: Rule, file: string, manifest: PackManifest): void {
  const here = (problem: string): never => fail(file, problem, rule.id);
  if (!manifest.changelog.some((entry) => entry.version === rule.since)) {
    here("since is not a version in the changelog");
  }
  if (compareVersions(rule.since, manifest.pack_version) > 0) {
    here("since is later than the pack version");
  }
}

/** True when the built-in changelog retired the id. */
const isRetired = (manifest: PackManifest, id: string): boolean =>
  manifest.changelog.some((entry) => entry.retired.some((r) => r.id === id));

function checkManifest(manifest: PackManifest): void {
  for (const version of [manifest.pack_version, ...manifest.changelog.map((e) => e.version)]) {
    if (!versionPattern.test(version)) fail(MANIFEST_FILE, "a version must be three numbers");
  }
  const { managed_schemas, tooling_schemas } = manifest.platform;
  if (tooling_schemas.some((name) => !managed_schemas.includes(name))) {
    fail(MANIFEST_FILE, "a tooling schema must also be a managed schema");
  }
}

/**
 * The rules of a pack directory, sorted by id; the built-in pack when no directory is given. An
 * `external` directory adds the detection rules of an external pack (`loadExternalPack`).
 */
export function loadRulePack(dir: URL = BUILT_IN_PACK, external?: string): RulePack {
  const root = fileURLToPath(dir);
  const seen: PackPart[] = [];
  const read = load(root, MANIFEST_FILE, "pack-manifest", seen) as PackManifest;
  checkManifest(read);
  // Tooling schemas: built-in list only, kept to the schemas this pack manages (R10).
  const builtIn = load(
    fileURLToPath(BUILT_IN_PACK),
    MANIFEST_FILE,
    "pack-manifest",
    [],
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
    for (const rule of (load(root, file, "rule-file", seen) as RuleFile).rules) {
      if (owner.has(rule.id))
        fail(file, `the id is also defined in ${owner.get(rule.id) ?? ""}`, rule.id);
      owner.set(rule.id, file);
      const times = added.get(rule.id) ?? 0;
      if (times !== 1) {
        fail(file, `the id is in ${times} changelog added lists, not exactly one`, rule.id);
      }
      if (isRetired(manifest, rule.id))
        fail(file, "the id is retired and is never reused", rule.id);
      checkRelease(rule, file, manifest);
      checkRule(rule, file);
      rules.push(rule);
    }
  }
  // Always the built-in directory: a pack a caller supplies carries rules only and cannot change
  // what is skipped as platform (R10).
  const inventories = loadInventories();
  const code = loadCodePack();
  const loaded = external === undefined ? null : loadExternalPack(external, { manifest, rules });
  return {
    manifest,
    rules: [...rules, ...(loaded?.rules ?? [])].sort((a, b) => compareText(a.id, b.id)),
    digest: packDigest([
      ...seen,
      ...[code, ...inventories].map(({ file, bytes }) => ({ path: file, bytes })),
    ]),
    inventories: inventories.map(({ inventory }) => inventory),
    external: loaded === null ? [] : [loaded.info],
  };
}

/**
 * The detection rules of an external pack directory: a `manifest.yaml` of the external shape and the
 * rule files it lists, read as the built-in pack's files are (no link, a size cap) with at most
 * `MAX_EXTERNAL_FILES` files. A rule has the built-in format and checks, except that it needs no
 * changelog entry; its id may be neither a built-in id nor one the built-in changelog retired (R10).
 */
function loadExternalPack(
  directory: string,
  builtIn: Pick<RulePack, "manifest" | "rules">,
): { rules: Rule[]; info: ExternalPackInfo } {
  const root = resolve(directory);
  let stat;
  try {
    stat = lstatSync(root);
  } catch {
    return fail(MANIFEST_FILE, "the pack directory cannot be read");
  }
  if (stat.isSymbolicLink()) fail(MANIFEST_FILE, "a symbolic link is not followed");
  if (!stat.isDirectory()) fail(MANIFEST_FILE, "the pack path must be a directory");
  const seen: PackPart[] = [];
  const manifest = load(
    root,
    MANIFEST_FILE,
    "external-pack-manifest",
    seen,
  ) as ExternalPackManifest;
  if (manifest.name === BUILT_IN_PACK_NAME) {
    fail(MANIFEST_FILE, `the name ${BUILT_IN_PACK_NAME} is the built-in pack's`);
  }
  if (manifest.files.length > MAX_EXTERNAL_FILES) {
    fail(MANIFEST_FILE, `the pack lists more than ${MAX_EXTERNAL_FILES} files`);
  }
  const taken = new Set(builtIn.rules.map((rule) => rule.id));
  const owner = new Map<string, string>();
  const rules: Rule[] = [];
  for (const file of manifest.files) {
    for (const rule of (load(root, file, "rule-file", seen) as RuleFile).rules) {
      if (taken.has(rule.id)) fail(file, "the id is a built-in rule's", rule.id);
      if (isRetired(builtIn.manifest, rule.id)) {
        fail(file, "the id is retired and is never reused", rule.id);
      }
      if (owner.has(rule.id)) {
        fail(file, `the id is also defined in ${owner.get(rule.id) ?? ""}`, rule.id);
      }
      owner.set(rule.id, file);
      checkRule(rule, file);
      rules.push(rule);
    }
  }
  return {
    rules,
    info: {
      name: manifest.name,
      version: manifest.pack_version,
      digest: packDigest(seen),
      rule_ids: rules.map((rule) => rule.id).sort(compareText),
    },
  };
}

/** What the code scan knows by name, from a pack directory's `code.yaml`. */
export function loadCodePack(dir: URL = BUILT_IN_PACK): {
  file: string;
  code: CodePack;
  /** The file as read, for the pack's digest. */
  bytes: Uint8Array;
} {
  const seen: PackPart[] = [];
  const code = load(fileURLToPath(dir), CODE_FILE, "code-pack", seen) as CodePack;
  return { file: CODE_FILE, code, bytes: (seen[0] as PackPart).bytes };
}

/**
 * The platform inventories of a pack directory, sorted by file name; none when the directory has no
 * `inventory/` folder. Each file is validated against the inventory schema.
 */
export function loadInventories(dir: URL = BUILT_IN_PACK): {
  file: string;
  inventory: PlatformInventory;
  /** The file as read, for the pack's digest. */
  bytes: Buffer;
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
      const bytes = readPackFile(root, file, {
        extension: ".json",
        maxBytes: MAX_INVENTORY_BYTES,
        maxText: MAX_INVENTORY_SIZE_TEXT,
      });
      try {
        document = JSON.parse(decode(file, bytes));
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
      return { file, inventory: document as PlatformInventory, bytes };
    });
}
