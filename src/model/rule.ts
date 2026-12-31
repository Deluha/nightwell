import type { FeatureArea } from "./areas.ts";
import type {
  Category,
  Confidence,
  ConnectionFailure,
  RuleStatus,
  Severity,
  SubjectKind,
  TieKind,
} from "./enumerations.ts";
import type { SourceRef } from "./finding.ts";
import type { PlatformInventory } from "./inventory.ts";

// The first part names the input the rule reads.
export const RULE_ID_PATTERN = "^(db|code|config)\\.[a-z0-9-]+\\.[a-z0-9-]+$";
export type RuleInput = "db" | "code" | "config";
export const ruleInput = (id: string): RuleInput => id.slice(0, id.indexOf(".")) as RuleInput;

// A member path of at most 200 characters, its parts joined by dots; `*` stands only for a whole
// part, and not for the first.
export const MEMBER_PATTERN = "^(?=.{1,200}$)[^.*\\s]+(\\.(\\*|[^.*\\s]+))*$";

/** A dotted key path of a configuration file, `*` standing for one whole key. */
export const CONFIG_PATH_PATTERN = "^(\\*|[^.*\\r\\n]+)(\\.(\\*|[^.*\\r\\n]+))*$";

// One line of pack data, such as a name or an ignore pattern, of a bounded length.
export const PACK_LINE_PATTERN = "^[^\\r\\n]{1,200}$";

// A release version, three numbers; the pack version, a rule's `since` and the changelog use it.
export const VERSION_PATTERN = "^\\d+\\.\\d+\\.\\d+$";

// A day, YYYY-MM-DD.
export const DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}$";

// Whether a hosted project's snapshot was ever used to check the pack: the literal `none`, or the
// day (YYYY-MM-DD) the snapshot was taken. The manifest and the report use it.
export const HOSTED_REFERENCE_PATTERN = `^(none|${DATE_PATTERN.slice(1, -1)})$`;

// The name of an external pack: a short slug. `built-in` also fits it and is refused for an external pack.
export const PACK_NAME_PATTERN = "^[a-z][a-z0-9-]{0,39}$";

/** What a report calls the rules of the built-in pack. */
export const BUILT_IN_PACK_NAME = "built-in";

// A file of an external pack: a relative path of plain name parts, so a name printed in a message
// carries nothing a terminal acts on.
export const EXTERNAL_FILE_PATTERN = "^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*\\.yaml$";

/** The most rule files an external pack may list. */
export const MAX_EXTERNAL_FILES = 64;

export type ValueSpec =
  { exact: string | string[] } | { prefix: string | string[] } | { glob: string | string[] };

/** A host glob, a path that a literal's path is or goes on from, or both; at least one. */
export interface UrlPattern {
  host?: string;
  path?: string;
}

export type Matcher =
  | { all: Matcher[] }
  | { any: Matcher[] }
  | { not: Matcher }
  | { "subject-kind": SubjectKind[] }
  | { "in-schema": ValueSpec }
  | { "calls-routine": ValueSpec }
  | { "references-relation": ValueSpec }
  | { "references-type": ValueSpec }
  | { "names-role": ValueSpec }
  | { "reads-setting": ValueSpec }
  | { "role-setting": ValueSpec }
  | { extension: ValueSpec }
  | { "publication-member": ValueSpec }
  | { privilege: { role: ValueSpec; privilege: string[] } }
  | { "exposed-schema": boolean }
  | { "sdk-factory": { package: ValueSpec; name: ValueSpec } }
  | { "sdk-call": string }
  | { "sdk-argument": ArgumentMatcher }
  | { "imports-package": ValueSpec }
  | { "environment-name": ValueSpec }
  | { "url-literal": UrlPattern }
  | { "request-header": { name: string; url: UrlPattern } }
  | { "literal-prefix": string }
  | { "declares-type": ValueSpec }
  | { "project-path": ValueSpec }
  | { "config-key": ConfigKey };

/**
 * A dotted key path of the project's configuration, `*` standing for one segment. With `switch`,
 * that key of the matched table turns the match off (`false`) or leaves it in doubt (no boolean).
 */
export type ConfigKey = string | { path: string; switch: string };

/**
 * An argument by its position, from 1, or a property of an object argument by its key; with `member`,
 * of the calls of that segment alone.
 */
export type ArgumentMatcher = ({ position: number } | { key: string }) &
  ({ value: ValueSpec } | { present: true }) & { member?: string };

/**
 * What a rule says instead when the deployment is self-hosted or local: its tie kind and wording
 * only, never severity, category or area. Omitted text falls back to the rule's own.
 */
export interface SelfHostedOverride {
  /** Null exactly when the rule's severity is portable. */
  tie_kind: TieKind | null;
  message: string;
  rationale?: string;
  resolution?: string;
  sources: SourceRef[];
}

export interface Rule {
  id: string;
  title: string;
  area: FeatureArea;
  category: Category;
  severity: Severity;
  /** Null exactly when the severity is portable. */
  tie_kind: TieKind | null;
  status: RuleStatus;
  /** The pack version the rule arrived in. */
  since: string;
  verified: string;
  component: { name: string; licence: string };
  rationale: string;
  resolution: string;
  message: string;
  sources: SourceRef[];
  /** The most confidence a finding of this rule may have; a weaker match keeps its own. */
  confidence?: Confidence;
  applies_when?: Matcher;
  match: Matcher;
  self_hosted?: SelfHostedOverride;
}

export interface RuleFile {
  schema_version: 1;
  family: string;
  rules: Rule[];
}

/** Platform-specific connection data; the library holds none of it (R2). */
export interface ConnectionRules {
  /** Passwords that are documentation placeholders; a connection string holding one is refused. */
  password_placeholders: string[];
  /** Host globs on which TLS verification can never be turned off. */
  platform_hosts: string[];
  hints: {
    failure: ConnectionFailure;
    hosts: string[];
    /** The hint applies only when the user name does not match this glob. */
    user_not_matching?: string;
    message: string;
  }[];
}

/** The pack formats this engine reads. */
export const PACK_FORMAT_VERSIONS: readonly PackManifest["pack_format_version"][] = [1];

export interface PackManifest {
  schema_version: 1;
  pack_version: string;
  pack_format_version: 1;
  verified_against: { cli: string; images: string[]; sdk: string[] };
  /** What the analyzer needs to tell platform objects from user objects and to find the exposed schemas. */
  platform: {
    connection: ConnectionRules;
    managed_schemas: string[];
    /**
     * The managed schemas a tool creates; their objects are the platform's whatever the inventory
     * lists.
     */
    tooling_schemas: string[];
    /** The schemas and roles whose presence marks a Supabase database. */
    signature: { schemas: string[]; roles: string[] };
    /** The schemas the API exposes until a flag or a collected setting says otherwise. */
    exposed_schemas_default: string[];
    /** The name of the role or database setting that holds the exposed-schema list. */
    exposed_schemas_setting: string;
    /**
     * `none` when no rule of the pack has been checked against a snapshot of a hosted project, else
     * the date (YYYY-MM-DD) such a snapshot was taken.
     */
    hosted_reference: string;
  };
  files: string[];
  changelog: {
    version: string;
    added: string[];
    retired: { id: string; replaced_by: string[] }[];
  }[];
}

/** The formats a project's configuration file may be written in. */
export const CONFIG_FORMATS = ["json", "jsonc", "toml"] as const;
export type ConfigFormat = (typeof CONFIG_FORMATS)[number];

/** What the code scan of a project needs to know by name; the library holds none of it (R2). */
export interface CodePack {
  schema_version: 1;
  /** Ignore patterns applied to every project, with the semantics of `.gitignore`. */
  ignore: string[];
  /** The npm names of the platform's JavaScript SDK packages. */
  sdk_packages: string[];
  /** Where an `https` module URL names a package: its host, and the path before the name. */
  module_urls: { host: string; path: string }[];
  /** SDKs in other languages: the manifest files that declare one and its package names. */
  other_sdks: { language: string; manifests: string[]; packages: string[] }[];
  /** Exports that make a client: the call returns it, or holds it in the property `client_in`. */
  factories: { package: string; name: string; client_in?: string }[];
  /** Exported types whose values are clients. */
  client_types: { package: string; name: string }[];
  /**
   * What a framework gives a client through without an import: a global function to call, or a member
   * path. Each counts in a unit whose manifest declares `module`.
   */
  accessors: {
    module: string;
    global?: string;
    member?: string[];
    /** `nothing` for a function whose call is only recorded. */
    gives: "client" | "nothing";
  }[];
  /** Member paths from a client whose first argument names an object of the project. */
  target_methods: string[];
  /** Which calls name an object of the database; the paths are member paths, `*` as in `sdk-call`. */
  database_links: {
    /** The schema of a call that names none. */
    default_schema: string;
    /** The member whose first argument names the schema. */
    schema_member: string;
    relations: string[];
    functions: string[];
    /** The `target_methods` under this member take a bucket's id first. */
    buckets: string;
    /** A listener for `event` names a relation by two properties of its second argument. */
    listeners: { paths: string[]; event: string; schema_key: string; table_key: string };
    /** The properties of a factory's argument that may change the default schema. */
    client_schema_options: string[];
  };
  /** Names a value that could not be followed is taken for a client by, as globs. */
  receiver_names: string[];
  /** Globs for what a key of the platform looks like: text of a project that matches is not shown. */
  key_shapes: string[];
  /**
   * The function directories: the direct children of a `parent` directory at any depth, and the
   * names their entry file has, in the order one is taken.
   */
  functions: { parent: string; entries: string[] };
  /** The configuration files and the keys of them whose values the analysis uses. */
  project_config: {
    /** The name of the directory that holds them, at any depth. */
    directory: string;
    /** A JSON form takes precedence over TOML. */
    files: { name: string; format: ConfigFormat }[];
    /** The key path of the list of exposed schemas. */
    exposed_schemas: string;
    /** The declared hooks: enabled ones whose URI names a function raise `rule` on it. */
    hooks: { path: string; uri_prefix: string; rule: string };
  };
}

/** The manifest of an external pack: detection rules only, nothing about the platform. */
export interface ExternalPackManifest {
  schema_version: 1;
  name: string;
  pack_version: string;
  pack_format_version: 1;
  files: string[];
}

/** An external pack that was loaded into a `RulePack`. */
export interface ExternalPackInfo {
  name: string;
  version: string;
  digest: string;
  /** The ids of its rules, which are also in `RulePack.rules`. */
  rule_ids: string[];
}

export interface RulePack {
  manifest: PackManifest;
  /** The built-in rules and those of every external pack, sorted by id. */
  rules: Rule[];
  /** `sha256:` and the hex digest of the built-in pack's files; see `packDigest`. */
  digest: string;
  external: ExternalPackInfo[];
  /** The platform inventories of the pack; a pack without any reads every managed schema as platform. */
  inventories?: PlatformInventory[];
}

/** The name of the pack that holds the rule: the external pack that lists its id, else the built-in one. */
export const packNameOf = (pack: Pick<RulePack, "external">, id: string): string =>
  pack.external.find((entry) => entry.rule_ids.includes(id))?.name ?? BUILT_IN_PACK_NAME;
