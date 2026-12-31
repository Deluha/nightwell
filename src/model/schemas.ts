import { FEATURE_AREAS } from "./areas.ts";
import {
  AREA_SCORE_STATUSES,
  BANDS,
  CATEGORIES,
  CHECK_RESULTS,
  CONFIDENCES,
  CONNECTION_FAILURES,
  COVERAGE_STATUSES,
  DEPLOYMENT_BASES,
  DEPLOYMENTS,
  EXPOSED_SCHEMA_SOURCES,
  FACT_SOURCES,
  FAILING_CLASSES,
  GATE_CHANGES,
  INPUT_STATUSES,
  INPUTS,
  INSTALLED_SHIM_STATES,
  INVENTORY_STATES,
  NOT_COMPARED_REASONS,
  OUTPUT_FORMATS,
  RULE_STATUSES,
  RULE_WORDINGS,
  SEVERITIES,
  SKIP_REASONS,
  SUBJECT_KINDS,
  SUPPRESSION_SOURCES,
  TARGETS,
  TIE_KINDS,
  TIE_SEVERITIES,
  TLS_STATES,
  IGNORE_SOURCES,
} from "./enumerations.ts";
import { FACTS_TRIGGERS, OPTION_AREAS, PLAN_ID_PATTERN } from "./plan.ts";
import {
  DIGEST_PATTERN,
  IGNORE_LINE_PATTERN,
  REASON_PATTERN,
  SCHEMA_NAME_PATTERN,
} from "./config.ts";
import {
  CONFIG_FORMATS,
  DATE_PATTERN,
  EXTERNAL_FILE_PATTERN,
  HOSTED_REFERENCE_PATTERN,
  PACK_FORMAT_VERSIONS,
  PACK_LINE_PATTERN,
  PACK_NAME_PATTERN,
  MEMBER_PATTERN,
  CONFIG_PATH_PATTERN,
  RULE_ID_PATTERN,
  VERSION_PATTERN,
} from "./rule.ts";
import {
  SHIM_ID_PATTERN,
  SHIM_MARKER_PATTERN,
  SHIM_OBJECT_KINDS,
  SHIM_OBJECT_PATTERN,
  SHIM_OMISSION_REASONS,
  SHIM_STAGES,
} from "./shim.ts";
import {
  CONSTRAINT_KINDS,
  DEFAULT_PRIVILEGE_OBJECT_TYPES,
  GRANT_TARGETS,
  LENGTH_BUCKETS,
  POLICY_COMMANDS,
  PRIVILEGE_TARGETS,
  RELATION_KINDS,
  REPLICA_IDENTITIES,
  ROUTINE_KINDS,
  TOKEN_TYPES,
} from "./snapshot.ts";

type Schema = Record<string, unknown>;

export const SCHEMA_NAMES = [
  "report",
  "snapshot",
  "rule-file",
  "pack-manifest",
  "external-pack-manifest",
  "code-pack",
  "inventory",
  "config",
  "score-definition",
  "plan-steps",
  "plan-options",
  "shim-index",
  "shim-output",
  "baseline",
  "check",
] as const;
export type SchemaName = (typeof SCHEMA_NAMES)[number];

const FINDING_ID_PATTERN = "^[0-9a-f]{16}$";
/** The name of a coverage entry's query. */
const QUERY_NAME_PATTERN = "^[a-z][a-z0-9-]{0,63}$";
/** A commit id of git, in either of its hashes. */
const COMMIT_PATTERN = "^([0-9a-f]{40}|[0-9a-f]{64})$";

const str: Schema = { type: "string" };
const bool: Schema = { type: "boolean" };
const version: Schema = { type: "string", pattern: VERSION_PATTERN };
const int: Schema = { type: "integer", minimum: 0 };
const nullable = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });
const list = (items: Schema): Schema => ({ type: "array", items });
const ref = (name: string): Schema => ({ $ref: `#/$defs/${name}` });
const oneOf = (values: readonly string[]): Schema => ({ enum: [...values] });
const packFormat: Schema = { enum: [...PACK_FORMAT_VERSIONS] };
const date: Schema = { type: "string", pattern: DATE_PATTERN };
const hostedReference: Schema = { type: "string", pattern: HOSTED_REFERENCE_PATTERN };

// Every object is closed: a key the model does not know is a failure.
function object(properties: Record<string, Schema>, optional: readonly string[] = []): Schema {
  return {
    type: "object",
    properties,
    required: Object.keys(properties).filter((key) => !optional.includes(key)),
    additionalProperties: false,
  };
}

const subject: Schema = object({
  kind: oneOf(SUBJECT_KINDS),
  schema: nullable(str),
  name: str,
  signature: nullable(str),
  parent: nullable(str),
});

const token: Schema = {
  ...object({ t: oneOf(TOKEN_TYPES), v: str, dynamic: { const: true } }, ["dynamic"]),
  // A placeholder carries a length bucket and nothing else.
  if: {
    type: "object",
    properties: { t: oneOf(["redacted-string", "redacted-number"]) },
    required: ["t"],
  },
  then: { type: "object", properties: { v: oneOf(LENGTH_BUCKETS) } },
};

const expression: Schema = object({ tokens: list(ref("Token")) });

const rolePosture: Schema = object({
  superuser: bool,
  bypass_rls: bool,
  owns_user_tables: bool,
  can_write: bool,
});

const coverageEntry: Schema = object({
  query: str,
  status: oneOf(COVERAGE_STATUSES),
  rows: int,
  detail: nullable(str),
});

const shimId: Schema = { type: "string", pattern: SHIM_ID_PATTERN };

const sourceRef: Schema = object({ url: str, read: date });

const findingSuppression = object(
  { reason: str, expires: nullable(date), expired: bool, by: { const: "inline" } },
  ["by"],
);

const finding: Schema = object(
  {
    id: { type: "string", pattern: FINDING_ID_PATTERN },
    rule_id: { type: "string", pattern: RULE_ID_PATTERN },
    area: oneOf(FEATURE_AREAS),
    category: oneOf(CATEGORIES),
    severity: oneOf(SEVERITIES),
    confidence: oneOf(CONFIDENCES),
    tie_kind: { enum: [...TIE_KINDS, null] },
    target: oneOf(TARGETS),
    subject: ref("Subject"),
    location: {
      oneOf: [
        object({ input: { const: "database" } }),
        object({
          input: { const: "code" },
          file: str,
          line: { type: "integer", minimum: 1 },
          column: { type: "integer", minimum: 1 },
          symbol: nullable(str),
        }),
        object({ input: { const: "project-config" }, file: str, key: str }),
      ],
    },
    evidence: object({
      fact_source: oneOf(FACT_SOURCES),
      matched: str,
      path: list(str),
    }),
    message: str,
    sources: list(ref("SourceRef")),
    suppression: findingSuppression,
    reaches: ref("Subject"),
    shim: shimId,
  },
  ["suppression", "reaches", "shim"],
);

const stringOrList: Schema = {
  anyOf: [str, { type: "array", items: str, minItems: 1 }],
};

const valueSpec: Schema = {
  oneOf: ["exact", "prefix", "glob"].map((key) => object({ [key]: stringOrList })),
};

const argumentMatcher: Schema = {
  oneOf: [{ position: { type: "integer", minimum: 1 } }, { key: str }].flatMap((where) =>
    [{ value: ref("ValueSpec") }, { present: { const: true } }].map((test) =>
      object({ ...where, ...test, member: str }, ["member"]),
    ),
  ),
};

const packLine: Schema = { type: "string", pattern: PACK_LINE_PATTERN };

const urlPath: Schema = { ...packLine, pattern: "^/[^\\r\\n]{0,199}$" };
// At least one of the two.
const urlPattern: Schema = {
  oneOf: [
    object({ host: packLine }),
    object({ path: urlPath }),
    object({ host: packLine, path: urlPath }),
  ],
};

// A dotted path of keys; `*` is a whole segment.
const configPath: Schema = { ...packLine, pattern: CONFIG_PATH_PATTERN };

const matcher: Schema = {
  oneOf: [
    object({ all: { type: "array", items: ref("Matcher"), minItems: 1 } }),
    object({ any: { type: "array", items: ref("Matcher"), minItems: 1 } }),
    object({ not: ref("Matcher") }),
    object({ "subject-kind": { type: "array", items: oneOf(SUBJECT_KINDS), minItems: 1 } }),
    ...[
      "in-schema",
      "calls-routine",
      "references-relation",
      "references-type",
      "names-role",
      "reads-setting",
      "role-setting",
      "extension",
      "publication-member",
    ].map((key) => object({ [key]: ref("ValueSpec") })),
    object({
      privilege: object({
        role: ref("ValueSpec"),
        privilege: { type: "array", items: str, minItems: 1 },
      }),
    }),
    object({ "exposed-schema": bool }),
    object({ "sdk-factory": object({ package: ref("ValueSpec"), name: ref("ValueSpec") }) }),
    object({
      "sdk-call": {
        type: "string",
        pattern: MEMBER_PATTERN,
      },
    }),
    object({ "sdk-argument": argumentMatcher }),
    object({ "imports-package": ref("ValueSpec") }),
    object({ "environment-name": ref("ValueSpec") }),
    object({ "url-literal": urlPattern }),
    object({ "request-header": object({ name: packLine, url: urlPattern }) }),
    object({ "literal-prefix": packLine }),
    object({ "declares-type": ref("ValueSpec") }),
    object({ "project-path": ref("ValueSpec") }),
    object({
      "config-key": {
        oneOf: [configPath, object({ path: configPath, switch: packLine })],
      },
    }),
  ],
};

const definitions: Record<string, Schema> = {
  Subject: subject,
  Expression: expression,
  Token: token,
  CoverageEntry: coverageEntry,
  RolePosture: rolePosture,
  SourceRef: sourceRef,
  Finding: finding,
  ValueSpec: valueSpec,
  Matcher: matcher,
};

const component = object({ name: str, licence: str });

const ruleSummary = object(
  {
    id: { type: "string", pattern: RULE_ID_PATTERN },
    title: str,
    status: oneOf(RULE_STATUSES),
    since: version,
    rationale: str,
    resolution: str,
    component,
    pack: { type: "string", pattern: PACK_NAME_PATTERN },
    wording: oneOf(RULE_WORDINGS),
  },
  ["wording"],
);

const selfHosted: Schema = object(
  {
    tie_kind: { enum: [...TIE_KINDS, null] },
    message: str,
    rationale: str,
    resolution: str,
    sources: { type: "array", items: ref("SourceRef"), minItems: 1 },
  },
  ["rationale", "resolution"],
);

const rule: Schema = {
  ...object(
    {
      id: { type: "string", pattern: RULE_ID_PATTERN },
      title: str,
      area: oneOf(FEATURE_AREAS),
      category: oneOf(CATEGORIES),
      severity: oneOf(SEVERITIES),
      tie_kind: { enum: [...TIE_KINDS, null] },
      status: oneOf(RULE_STATUSES),
      since: version,
      verified: date,
      component,
      rationale: str,
      resolution: str,
      message: str,
      sources: { type: "array", items: ref("SourceRef"), minItems: 1 },
      confidence: oneOf(CONFIDENCES),
      applies_when: ref("Matcher"),
      match: ref("Matcher"),
      self_hosted: selfHosted,
    },
    ["confidence", "applies_when", "self_hosted"],
  ),
  // A portable rule carries no tie kind, and neither does its self-hosted override; every other
  // rule and override carries one.
  if: { type: "object", properties: { severity: { const: "portable" } }, required: ["severity"] },
  then: {
    type: "object",
    properties: {
      tie_kind: { type: "null" },
      self_hosted: { type: "object", properties: { tie_kind: { type: "null" } } },
    },
  },
  else: {
    type: "object",
    properties: {
      tie_kind: oneOf(TIE_KINDS),
      self_hosted: { type: "object", properties: { tie_kind: oneOf(TIE_KINDS) } },
    },
  },
};

const snapshotBody = object({
  schema_version: { const: 1 },
  header: object({
    tool_version: str,
    server_version_num: int,
    created_at: str,
    label: nullable(str),
    tls: oneOf(TLS_STATES),
    connecting_role: ref("RolePosture"),
    platform_host: bool,
    confidential: { const: true },
  }),
  coverage: list(ref("CoverageEntry")),
  redaction: object({ strings: int, numbers: int, comments: int }),
  schemas: list(object({ name: str, owner: str, extension: nullable(str) })),
  roles: list(
    object({
      name: str,
      superuser: bool,
      bypass_rls: bool,
      can_login: bool,
      member_of: list(str),
      settings: list(object({ name: str, database: nullable(str), value: ref("Expression") })),
    }),
  ),
  relations: list(
    object({
      schema: str,
      name: str,
      kind: oneOf(RELATION_KINDS),
      owner: str,
      rls_enabled: bool,
      rls_forced: bool,
      replica_identity: oneOf(REPLICA_IDENTITIES),
      extension: nullable(str),
      partitions: int,
      definition: nullable(ref("Expression")),
      columns: list(
        object({
          name: str,
          type: str,
          default: nullable(ref("Expression")),
          generated: nullable(ref("Expression")),
        }),
      ),
    }),
  ),
  constraints: list(
    object({
      schema: str,
      table: str,
      name: str,
      kind: oneOf(CONSTRAINT_KINDS),
      definition: ref("Expression"),
      references: nullable(object({ schema: str, table: str })),
    }),
  ),
  policies: list(
    object({
      schema: str,
      table: str,
      name: str,
      command: oneOf(POLICY_COMMANDS),
      permissive: bool,
      roles: list(str),
      using: nullable(ref("Expression")),
      with_check: nullable(ref("Expression")),
    }),
  ),
  routines: list(
    object({
      schema: str,
      name: str,
      signature: str,
      kind: oneOf(ROUTINE_KINDS),
      language: str,
      security_definer: bool,
      owner: str,
      search_path: nullable(list(str)),
      result_type: str,
      body: nullable(ref("Expression")),
      extension: nullable(str),
    }),
  ),
  triggers: list(
    object({
      schema: str,
      table: str,
      name: str,
      routine: object({ schema: str, name: str, signature: str }),
      definition: ref("Expression"),
      enabled: bool,
    }),
  ),
  event_triggers: list(
    object({
      name: str,
      event: str,
      routine: object({ schema: str, name: str, signature: str }),
      enabled: bool,
    }),
  ),
  grants: list(
    object({
      on: oneOf(GRANT_TARGETS),
      schema: nullable(str),
      name: str,
      signature: nullable(str),
      grantor: str,
      grantee: str,
      privilege: str,
      grantable: bool,
    }),
  ),
  default_privileges: list(
    object({
      role: str,
      schema: nullable(str),
      object_type: oneOf(DEFAULT_PRIVILEGE_OBJECT_TYPES),
      grantee: str,
      privilege: str,
      grantable: bool,
    }),
  ),
  publications: list(
    object({
      name: str,
      owner: str,
      all_tables: bool,
      tables: list(object({ schema: str, table: str })),
      schemas: list(str),
    }),
  ),
  extensions: list(object({ name: str, version: str, schema: str })),
  privileges: list(
    object({
      role: str,
      on: oneOf(PRIVILEGE_TARGETS),
      schema: str,
      name: str,
      signature: nullable(str),
      granted: list(str),
    }),
  ),
  database_settings: list(object({ name: str, database: nullable(str), value: ref("Expression") })),
  dependencies: list(object({ from: ref("Subject"), to: ref("Subject") })),
  comments: list(
    object(
      {
        on: ref("Subject"),
        length_bucket: oneOf(LENGTH_BUCKETS),
        shim: nullable({ type: "string", pattern: SHIM_MARKER_PATTERN }),
      },
      ["shim"],
    ),
  ),
  cron_jobs: list(
    object({
      name: str,
      schedule: str,
      active: bool,
      command: nullable(ref("Expression")),
      over_cap: bool,
    }),
  ),
  vault_secrets: list(object({ name: str })),
  queues: list(object({ name: str, unlogged: bool, partitioned: bool })),
  buckets: list(object({ id: str, name: str, public: bool })),
  platform_migrations: object({ auth: nullable(str), storage: nullable(str) }),
  foreign_servers: list(object({ name: str, wrapper: str, handler_extension: nullable(str) })),
  user_mappings: list(object({ server: str, role: str })),
  security_labels: list(
    object({ provider: str, object_type: str, schema: nullable(str), name: str }),
  ),
});

const codeReport = object({
  units: list(
    object({
      path: str,
      name: nullable(str),
      sdk_packages: list(object({ name: str, range: nullable(str), locked: nullable(str) })),
    }),
  ),
  files: object({ parsed: int, skipped: int, failed: int }),
  ignored: list(object({ source: oneOf(IGNORE_SOURCES), skipped: int })),
  links_skipped: int,
});

const counted = (keys: readonly string[]): Schema =>
  object(Object.fromEntries(keys.map((key) => [key, int])));

const areaScore: Schema = object({
  area: oneOf(FEATURE_AREAS),
  status: oneOf(AREA_SCORE_STATUSES),
  gaps: list(object({ input: oneOf(INPUTS), status: oneOf(INPUT_STATUSES) })),
  band: nullable(oneOf(BANDS)),
  ties: nullable(
    list(
      object(
        {
          confidence: oneOf(CONFIDENCES),
          severities: counted(TIE_SEVERITIES),
          tie_kinds: counted(TIE_KINDS),
          resolutions: counted(["shim", "per_item"]),
        },
        ["resolutions"],
      ),
    ),
  ),
  share: nullable(object({ tied: int, total: int })),
});

const score: Schema = object({ definition_version: int, areas: list(areaScore) });

const planId: Schema = { type: "string", pattern: PLAN_ID_PATTERN };
const findingIds = list({ type: "string", pattern: FINDING_ID_PATTERN });
const flag: Schema = { const: true };
const some = (items: Schema): Schema => ({ type: "array", items, minItems: 1 });
const optionAreas = list(oneOf(OPTION_AREAS));
const sourceRefs = list(ref("SourceRef"));

const optionGroup: Schema = object({
  area: oneOf(OPTION_AREAS),
  kinds: some(
    object({
      id: planId,
      title: str,
      entries: some(
        object(
          {
            name: str,
            url: { type: "string", pattern: "^https://" },
            licence: str,
            checked: date,
            keep_component: flag,
          },
          ["keep_component"],
        ),
      ),
    }),
  ),
});

const planReport: Schema = object({
  definition_version: int,
  shims_assumed: bool,
  steps: list(
    object({
      id: planId,
      title: str,
      area: oneOf(FEATURE_AREAS),
      summary: str,
      assessed: bool,
      layer: { type: "integer", minimum: 1 },
      because: object(
        { always: flag, rules: list(str), facts: oneOf(FACTS_TRIGGERS), shims: flag },
        ["always", "rules", "facts", "shims"],
      ),
      findings: findingIds,
      only_possible: int,
      shims: list(shimId),
      after: list(object({ step: planId, relaxed_by: shimId }, ["relaxed_by"])),
      options: optionAreas,
      sources: sourceRefs,
    }),
  ),
  options: list(optionGroup),
  unplanned: findingIds,
  suppressed: int,
  experimental: int,
});

const reportBody = object(
  {
    schema_version: { const: 1 },
    tool: object({ name: { const: "nightwell" }, version: str }),
    pack: object({
      version: str,
      format_version: int,
      digest: { type: "string", pattern: DIGEST_PATTERN },
      external: list(
        object({
          name: { type: "string", pattern: PACK_NAME_PATTERN },
          version: str,
          digest: { type: "string", pattern: DIGEST_PATTERN },
        }),
      ),
    }),
    label: nullable(str),
    config: nullable(
      object({
        path: str,
        digest: { type: "string", pattern: DIGEST_PATTERN },
        rules_off: list(object({ id: { type: "string", pattern: RULE_ID_PATTERN }, reason: str })),
      }),
    ),
    created_at: str,
    tls: nullable(oneOf(TLS_STATES)),
    connecting_role: nullable(ref("RolePosture")),
    platform: nullable(
      object({
        deployment: oneOf(DEPLOYMENTS),
        basis: list(oneOf(DEPLOYMENT_BASES)),
        inventory: oneOf(INVENTORY_STATES),
        hosted_reference: hostedReference,
      }),
    ),
    inputs: object(Object.fromEntries(INPUTS.map((input) => [input, oneOf(INPUT_STATUSES)]))),
    code: nullable(codeReport),
    exposed_schemas: nullable(object({ values: list(str), source: oneOf(EXPOSED_SCHEMA_SOURCES) })),
    coverage: list(ref("CoverageEntry")),
    rules: list(ruleSummary),
    findings: list(ref("Finding")),
    score,
    plan: planReport,
    not_assessed: list(str),
    installed_shims: list(
      object(
        {
          id: { type: "string", pattern: SHIM_ID_PATTERN },
          variant_of: { type: "string", pattern: SHIM_ID_PATTERN },
          version: int,
          shipped_version: int,
          state: oneOf(INSTALLED_SHIM_STATES),
          dependents: list(ref("Subject")),
        },
        ["variant_of"],
      ),
    ),
  },
  ["score", "installed_shims", "plan"],
);

const ruleFileBody = object({
  schema_version: { const: 1 },
  family: { type: "string", pattern: "^[a-z0-9-]+$" },
  rules: list(rule),
});

const packManifestBody = object({
  schema_version: { const: 1 },
  pack_version: str,
  pack_format_version: packFormat,
  verified_against: object({ cli: str, images: list(str), sdk: list(str) }),
  platform: object({
    connection: object({
      password_placeholders: list(str),
      platform_hosts: list(str),
      hints: list(
        object(
          {
            failure: oneOf(CONNECTION_FAILURES),
            hosts: list(str),
            user_not_matching: str,
            message: str,
          },
          ["user_not_matching"],
        ),
      ),
    }),
    managed_schemas: list(str),
    tooling_schemas: list(str),
    signature: object({ schemas: list(str), roles: list(str) }),
    exposed_schemas_default: list(str),
    exposed_schemas_setting: str,
    hosted_reference: hostedReference,
  }),
  files: list(str),
  changelog: list(
    object({
      version: str,
      added: list({ type: "string", pattern: RULE_ID_PATTERN }),
      retired: list(
        object({
          id: { type: "string", pattern: RULE_ID_PATTERN },
          replaced_by: list({ type: "string", pattern: RULE_ID_PATTERN }),
        }),
      ),
    }),
  ),
});

const externalPackManifestBody = object({
  schema_version: { const: 1 },
  name: { type: "string", pattern: PACK_NAME_PATTERN },
  pack_version: version,
  pack_format_version: packFormat,
  files: list({ type: "string", pattern: EXTERNAL_FILE_PATTERN }),
});

const packLines = list(packLine);

const memberPaths = list({ type: "string", pattern: MEMBER_PATTERN });

const codePackBody = object({
  schema_version: { const: 1 },
  ignore: packLines,
  sdk_packages: packLines,
  module_urls: list(object({ host: packLine, path: packLine })),
  other_sdks: list(object({ language: packLine, manifests: packLines, packages: packLines })),
  factories: list(
    object({ package: packLine, name: packLine, client_in: packLine }, ["client_in"]),
  ),
  client_types: list(object({ package: packLine, name: packLine })),
  accessors: list(
    object(
      {
        module: packLine,
        global: packLine,
        member: packLines,
        gives: oneOf(["client", "nothing"]),
      },
      ["global", "member"],
    ),
  ),
  target_methods: packLines,
  database_links: object({
    default_schema: packLine,
    schema_member: packLine,
    relations: memberPaths,
    functions: memberPaths,
    buckets: packLine,
    listeners: object({
      paths: memberPaths,
      event: packLine,
      schema_key: packLine,
      table_key: packLine,
    }),
    client_schema_options: packLines,
  }),
  receiver_names: packLines,
  key_shapes: packLines,
  functions: object({ parent: packLine, entries: packLines }),
  project_config: object({
    directory: packLine,
    files: list(object({ name: packLine, format: oneOf(CONFIG_FORMATS) })),
    exposed_schemas: configPath,
    hooks: object({
      path: configPath,
      uri_prefix: packLine,
      rule: { type: "string", pattern: RULE_ID_PATTERN },
    }),
  }),
});

const inventoryBody = object({
  inventory_format_version: { const: 1 },
  image: str,
  fingerprint: object({
    server_version_num: int,
    extensions: list(object({ name: str, version: str })),
    auth_migration: nullable(str),
    storage_migration: nullable(str),
  }),
  objects: list(ref("Subject")),
  database_grants: list(object({ grantee: str, privilege: str })),
});

const reason: Schema = { type: "string", pattern: REASON_PATTERN };
const ruleId: Schema = { type: "string", pattern: RULE_ID_PATTERN };

const configBody = object(
  {
    schema_version: { const: 1 },
    label: str,
    exposed_schemas: {
      type: "array",
      items: { type: "string", pattern: SCHEMA_NAME_PATTERN },
      minItems: 1,
    },
    format: oneOf(OUTPUT_FORMATS),
    rules_off: list(object({ rule: ruleId, reason })),
    suppressions: list({
      oneOf: [
        object({ id: { type: "string", pattern: FINDING_ID_PATTERN }, reason, expires: date }, [
          "expires",
        ]),
        object({ rule: ruleId, object: ref("Subject"), reason, expires: date }, ["expires"]),
      ],
    }),
    ignore: list({ type: "string", pattern: IGNORE_LINE_PATTERN }),
    gate: object({ fail_on: oneOf(SEVERITIES) }, ["fail_on"]),
  },
  ["label", "exposed_schemas", "format", "rules_off", "suppressions", "ignore", "gate"],
);

const atLeastOne: Schema = { type: "integer", minimum: 1 };
const bandThreshold: Schema = object({ ties: atLeastOne, redesign: atLeastOne }, ["redesign"]);

const scoreDefinitionBody = object({
  schema_version: { const: 1 },
  definition_version: atLeastOne,
  band_confidences: { type: "array", items: oneOf(CONFIDENCES), minItems: 1 },
  bands: object(
    Object.fromEntries(
      BANDS.filter((band) => band !== "none").map((band) => [band, bandThreshold]),
    ),
  ),
  areas: object(
    Object.fromEntries(
      FEATURE_AREAS.map((area) => [
        area,
        object({
          inputs: { type: "array", items: oneOf(INPUTS), minItems: 1 },
          share: nullable(object({ outside_managed_schemas: bool, match: ref("Matcher") })),
        }),
      ]),
    ),
  ),
});

const planStepsBody = object({
  schema_version: { const: 1 },
  definition_version: atLeastOne,
  steps: some(
    object({
      id: planId,
      title: packLine,
      area: oneOf(FEATURE_AREAS),
      summary: str,
      assessed: bool,
      trigger: {
        oneOf: [
          oneOf(["always", "shims"]),
          object({ rules: some(ruleId) }),
          object({ facts: ref("Matcher") }),
        ],
      },
      resolves: list(ruleId),
      options: optionAreas,
      sources: sourceRefs,
      after: list(object({ step: planId, when: some(ruleId), shim: shimId }, ["when", "shim"])),
    }),
  ),
});

const planOptionsBody = object({
  schema_version: { const: 1 },
  criteria: some(str),
  areas: some(optionGroup),
});

const shimIndexBody = object({
  schema_version: { const: 1 },
  shims: {
    type: "array",
    items: object(
      {
        id: shimId,
        version: atLeastOne,
        title: packLine,
        stage: oneOf(SHIM_STAGES),
        requires: list(shimId),
        variant_of: nullable(shimId),
        answers: list(ruleId),
        asked_by: list(ruleId),
        objects: {
          type: "array",
          items: object({
            kind: oneOf(SHIM_OBJECT_KINDS),
            name: { type: "string", pattern: SHIM_OBJECT_PATTERN },
          }),
        },
      },
      ["asked_by"],
    ),
    minItems: 1,
  },
});

const omission = oneOf(SHIM_OMISSION_REASONS);

const shimOutputBody = object({
  schema_version: { const: 1 },
  tool: object({ name: { const: "nightwell" }, version: str }),
  shims: list(
    object({
      id: shimId,
      version: int,
      title: str,
      stage: oneOf(SHIM_STAGES),
      apply: str,
      remove: str,
      because: object({ rules: list(str), dependencies: int, required_by: list(shimId) }),
    }),
  ),
  omitted: object({
    columns: list(object({ name: str, type: nullable(str), reason: omission })),
    keys: list(
      object({
        schema: str,
        table: str,
        constraint: str,
        columns: list(str),
        reason: omission,
      }),
    ),
  }),
  coverage_complete: bool,
});

const digest: Schema = { type: "string", pattern: DIGEST_PATTERN };
const findingId: Schema = { type: "string", pattern: FINDING_ID_PATTERN };
const toolStamp: Schema = object({ name: { const: "nightwell" }, version: str });
const perInput = (value: (input: (typeof INPUTS)[number]) => Schema): Schema =>
  object(Object.fromEntries(INPUTS.map((input) => [input, value(input)])));

// A submodule is told with its commit, and nothing else has one.
const skippedFile: Schema = {
  oneOf: [
    object({
      path: str,
      reason: { const: "submodule" },
      commit: { type: "string", pattern: COMMIT_PATTERN },
    }),
    object({ path: str, reason: oneOf(SKIP_REASONS.filter((reason) => reason !== "submodule")) }),
  ],
};

const gapFields = {
  query: { type: "string", pattern: QUERY_NAME_PATTERN },
  status: oneOf(COVERAGE_STATUSES),
};
const baselineInput = (gap: Record<string, Schema>): Schema =>
  object({ status: oneOf(AREA_SCORE_STATUSES), gaps: list(object(gap)) });

const baselineBody = object({
  schema_version: { const: 1 },
  tool: toolStamp,
  pack: object({
    version: str,
    digest,
    external: list(object({ name: str, version: str, digest })),
    rules: list(object({ id: ruleId, digest })),
  }),
  // A database query's rows are its results, so only the other inputs count their gaps.
  inputs: perInput((input) =>
    baselineInput(input === "database" ? gapFields : { ...gapFields, count: int }),
  ),
  exposed_schemas: nullable(object({ values: list(str), source: oneOf(EXPOSED_SCHEMA_SOURCES) })),
  findings: list(
    object(
      {
        id: findingId,
        rule_id: ruleId,
        input: oneOf(INPUTS),
        severity: oneOf(SEVERITIES),
        suppressed: oneOf(SUPPRESSION_SOURCES),
        experimental: { const: true },
        rule_digest: digest,
      },
      ["suppressed", "experimental", "rule_digest"],
    ),
  ),
  skipped: nullable(list(skippedFile)),
});

const findingRef: Schema = object({ id: findingId, rule_id: ruleId });

const checkBody = object({
  schema_version: { const: 1 },
  tool: toolStamp,
  result: oneOf(CHECK_RESULTS),
  fail_on: oneOf(SEVERITIES),
  failing: list(oneOf(FAILING_CLASSES)),
  baseline: nullable(object({ tool_version: str, pack_version: str, pack_digest: digest })),
  pack: object({ version: str, digest }),
  inputs: perInput(() =>
    object({ baseline: oneOf(AREA_SCORE_STATUSES), current: oneOf(AREA_SCORE_STATUSES) }),
  ),
  new: list(ref("Finding")),
  raised: list(ref("Finding")),
  pack_changed: list(ref("Finding")),
  unchanged: list(findingRef),
  suppressed: list(findingRef),
  resolved: list(findingRef),
  not_compared: list(
    object({ id: findingId, rule_id: ruleId, reason: oneOf(NOT_COMPARED_REASONS) }),
  ),
  experimental_rules: list(ruleId),
  trusted_commit: nullable({ type: "string", pattern: COMMIT_PATTERN }),
  gate_changed: list(object({ change: oneOf(GATE_CHANGES), detail: nullable(str) })),
  newly_skipped: list(skippedFile),
  skipped_listed: object({ baseline: bool, current: bool }),
  stale_suppressions: list(str),
});

// The definitions each schema reaches, directly or through another definition.
const NEEDS: Record<SchemaName, readonly string[]> = {
  report: ["Subject", "CoverageEntry", "RolePosture", "SourceRef", "Finding"],
  snapshot: ["Subject", "Expression", "Token", "CoverageEntry", "RolePosture"],
  "rule-file": ["SourceRef", "ValueSpec", "Matcher"],
  "pack-manifest": [],
  "external-pack-manifest": [],
  "code-pack": [],
  inventory: ["Subject"],
  config: ["Subject"],
  "score-definition": ["ValueSpec", "Matcher"],
  "plan-steps": ["SourceRef", "ValueSpec", "Matcher"],
  "plan-options": [],
  "shim-index": [],
  "shim-output": [],
  baseline: [],
  check: ["Subject", "SourceRef", "Finding"],
};

const BODIES: Record<SchemaName, Schema> = {
  report: reportBody,
  snapshot: snapshotBody,
  "rule-file": ruleFileBody,
  "pack-manifest": packManifestBody,
  "external-pack-manifest": externalPackManifestBody,
  "code-pack": codePackBody,
  inventory: inventoryBody,
  config: configBody,
  "score-definition": scoreDefinitionBody,
  "plan-steps": planStepsBody,
  "plan-options": planOptionsBody,
  "shim-index": shimIndexBody,
  "shim-output": shimOutputBody,
  baseline: baselineBody,
  check: checkBody,
};

// The release tag a package version belongs to: the version without any prerelease suffix.
export function schemaTag(version: string): string {
  const release = /^\d+\.\d+\.\d+/.exec(version)?.[0];
  if (release === undefined) throw new Error("the package version is not a release version");
  return `v${release}`;
}

export function buildSchemas(tag: string): Record<SchemaName, object> {
  const build = (name: SchemaName): Schema => {
    const needed = NEEDS[name];
    return {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: `https://raw.githubusercontent.com/Deluha/nightwell/${tag}/schema/${name}.schema.json`,
      ...BODIES[name],
      ...(needed.length === 0
        ? {}
        : { $defs: Object.fromEntries(needed.map((key) => [key, definitions[key]])) }),
    };
  };
  return {
    report: build("report"),
    snapshot: build("snapshot"),
    "rule-file": build("rule-file"),
    "pack-manifest": build("pack-manifest"),
    "external-pack-manifest": build("external-pack-manifest"),
    "code-pack": build("code-pack"),
    inventory: build("inventory"),
    config: build("config"),
    "score-definition": build("score-definition"),
    "plan-steps": build("plan-steps"),
    "plan-options": build("plan-options"),
    "shim-index": build("shim-index"),
    "shim-output": build("shim-output"),
    baseline: build("baseline"),
    check: build("check"),
  };
}
