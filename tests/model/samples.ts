// Minimal valid documents, one per schema, shared by the schema tests.
export const source = { url: "https://supabase.com/docs/x", read: "2026-12-02" };
export const matcher = {
  all: [{ "in-schema": { exact: "auth" } }, { not: { extension: { glob: "p*" } } }],
};
export const rule = {
  id: "db.auth.helper-call",
  title: "t",
  area: "auth",
  category: "function-call",
  severity: "needs-replacement",
  tie_kind: "open-source-service",
  status: "stable",
  since: "0.1.0",
  verified: "2026-12-02",
  component: { name: "c", licence: "l" },
  rationale: "r",
  resolution: "s",
  message: "m",
  sources: [source],
  match: matcher,
};
export const finding = {
  id: "0123456789abcdef",
  rule_id: "db.auth.helper-call",
  area: "auth",
  category: "function-call",
  severity: "needs-replacement",
  confidence: "certain",
  tie_kind: "open-source-service",
  target: "static",
  subject: { kind: "function", schema: "public", name: "f", signature: "", parent: null },
  location: { input: "database" },
  evidence: { fact_source: "token-stream", matched: "m", path: [] },
  message: "m",
  sources: [source],
};
export const snapshot = {
  schema_version: 1,
  header: {
    tool_version: "0.1.0",
    server_version_num: 170000,
    created_at: "2026-12-02T00:00:00Z",
    label: null,
    tls: "verified",
    connecting_role: {
      superuser: false,
      bypass_rls: false,
      owns_user_tables: false,
      can_write: false,
    },
    platform_host: false,
    confidential: true,
  },
  coverage: [{ query: "q", status: "complete", rows: 0, detail: null }],
  redaction: { strings: 0, numbers: 0, comments: 0 },
  schemas: [],
  roles: [],
  relations: [],
  constraints: [],
  policies: [],
  routines: [],
  triggers: [],
  event_triggers: [],
  grants: [],
  default_privileges: [],
  publications: [],
  extensions: [],
  dependencies: [],
  privileges: [],
  database_settings: [],
  comments: [],
  cron_jobs: [],
  vault_secrets: [],
  queues: [],
  buckets: [],
  platform_migrations: { auth: null, storage: null },
  foreign_servers: [],
  user_mappings: [],
  security_labels: [],
};
export const report = {
  schema_version: 1,
  tool: { name: "nightwell", version: "0.1.0" },
  pack: { version: "1", format_version: 1, digest: `sha256:${"0".repeat(64)}`, external: [] },
  label: null,
  config: null,
  created_at: "2026-12-02T00:00:00Z",
  tls: "verified",
  connecting_role: {
    superuser: false,
    bypass_rls: false,
    owns_user_tables: false,
    can_write: false,
  },
  platform: {
    deployment: "self-hosted-or-local",
    basis: ["signature-schemas", "signature-roles"],
    inventory: "matched",
    hosted_reference: "none",
  },
  inputs: { database: "scanned", code: "not-provided", "project-config": "not-provided" },
  code: null,
  exposed_schemas: { values: ["public"], source: "assumed" },
  coverage: [],
  rules: [],
  findings: [finding],
  not_assessed: [],
};
export const ruleFile = { schema_version: 1, family: "auth", rules: [rule] };
export const manifest = {
  schema_version: 1,
  pack_version: "1",
  pack_format_version: 1,
  verified_against: { cli: "1", images: [], sdk: [] },
  platform: {
    connection: { password_placeholders: [], platform_hosts: [], hints: [] },
    managed_schemas: ["auth"],
    tooling_schemas: [],
    signature: { schemas: ["auth"], roles: ["anon"] },
    exposed_schemas_default: ["public"],
    exposed_schemas_setting: "s.schemas",
    hosted_reference: "none",
  },
  files: ["auth.json"],
  changelog: [{ version: "1", added: ["db.auth.helper-call"], retired: [] }],
};
export const externalManifest = {
  schema_version: 1,
  name: "team-rules",
  pack_version: "1.0.0",
  pack_format_version: 1,
  files: ["team.yaml"],
};
export const codePack = {
  schema_version: 1,
  ignore: ["node_modules/"],
  sdk_packages: ["a-package"],
  module_urls: [{ host: "a.example", path: "/" }],
  other_sdks: [{ language: "Dart", manifests: ["pubspec.yaml"], packages: ["a_package"] }],
  factories: [{ package: "a-package", name: "make", client_in: "client" }],
  client_types: [{ package: "a-package", name: "Client" }],
  accessors: [{ module: "a-framework", global: "useClient", gives: "client" }],
  target_methods: ["from"],
  database_links: {
    default_schema: "main",
    schema_member: "schema",
    relations: ["from", "schema.from"],
    functions: ["rpc"],
    buckets: "files",
    listeners: { paths: ["channel.*.on"], event: "changes", schema_key: "s", table_key: "t" },
    client_schema_options: ["db"],
  },
  receiver_names: ["client*"],
  key_shapes: ["*a_key_*"],
  functions: { parent: "functions", entries: ["index.ts"] },
  project_config: {
    directory: "platform",
    files: [{ name: "config.toml", format: "toml" }],
    exposed_schemas: "api.schemas",
    hooks: { path: "auth.hook.*", uri_prefix: "pg-functions://", rule: "db.auth.hook-function" },
  },
};
export const inventory = {
  inventory_format_version: 1,
  image: "supabase/postgres:17.0.0.001@sha256:abc",
  fingerprint: {
    server_version_num: 170000,
    extensions: [{ name: "pg_graphql", version: "1.5.11" }],
    auth_migration: "20250101000000",
    storage_migration: null,
  },
  objects: [{ kind: "table", schema: "auth", name: "users", signature: null, parent: null }],
  database_grants: [{ grantee: "postgres", privilege: "CREATE" }],
};
export const config = {
  schema_version: 1,
  label: "before the move",
  exposed_schemas: ["public"],
  format: "json",
  rules_off: [{ rule: "db.auth.helper-call", reason: "tracked elsewhere" }],
  suppressions: [
    { id: "0123456789abcdef", reason: "accepted", expires: "2027-01-31" },
    {
      rule: "db.auth.helper-call",
      object: { kind: "function", schema: "public", name: "f", signature: "", parent: null },
      reason: "accepted",
    },
  ],
};
export const scoreDefinition = {
  schema_version: 1,
  definition_version: 1,
  band_confidences: ["certain"],
  bands: { low: { ties: 1 }, medium: { ties: 2, redesign: 1 }, high: { ties: 3 } },
  areas: {
    database: {
      inputs: ["database"],
      share: { outside_managed_schemas: true, match: matcher },
    },
    auth: { inputs: ["database"], share: null },
    storage: { inputs: ["database"], share: null },
    realtime: { inputs: ["database"], share: null },
    "edge-functions": { inputs: ["database"], share: null },
    rest: { inputs: ["database"], share: null },
  },
};
export const shimIndex = {
  schema_version: 1,
  shims: [
    {
      id: "a-shim",
      version: 1,
      title: "t",
      stage: "before-schema",
      requires: [],
      variant_of: null,
      answers: ["db.auth.helper-call"],
      objects: [{ kind: "function", name: "a.f()" }],
    },
  ],
};
export const shimOutput = {
  schema_version: 1,
  tool: { name: "nightwell", version: "0.1.0" },
  shims: [
    {
      id: "a-shim",
      version: 1,
      title: "t",
      stage: "before-schema",
      apply: "01-a-shim.apply.sql",
      remove: "01-a-shim.remove.sql",
      because: { rules: ["db.auth.helper-call"], dependencies: 1, required_by: [] },
    },
  ],
  omitted: {
    columns: [{ name: "c", type: null, reason: "type-not-recorded" }],
    keys: [
      {
        schema: "s",
        table: "t",
        constraint: "k",
        columns: ["c"],
        reason: "column-not-covered",
      },
    ],
  },
  coverage_complete: true,
};
const planSteps = {
  schema_version: 1,
  definition_version: 1,
  steps: [
    {
      id: "a-step",
      title: "t",
      area: "database",
      summary: "s",
      assessed: true,
      trigger: "always",
      resolves: ["db.auth.helper-call"],
      options: ["auth"],
      sources: [{ url: "https://supabase.com/docs/guides/auth", read: "2026-12-28" }],
      after: [{ step: "a-step", when: ["db.auth.helper-call"], shim: "a-shim" }],
    },
  ],
};

const planOptions = {
  schema_version: 1,
  criteria: ["A public link."],
  areas: [
    {
      area: "auth",
      kinds: [
        {
          id: "a-kind",
          title: "t",
          entries: [
            {
              name: "n",
              url: "https://github.com/owner/name",
              licence: "MIT",
              checked: "2026-12-28",
              keep_component: true,
            },
          ],
        },
      ],
    },
  ],
};

const digest = `sha256:${"0".repeat(64)}`;
const covered = { status: "scanned", gaps: [] };

const baseline = {
  schema_version: 1,
  tool: { name: "nightwell", version: "0.1.0" },
  pack: {
    version: "0.1.0",
    digest,
    external: [{ name: "extra", version: "1.0.0", digest }],
    rules: [{ id: "db.vault.secret", digest }],
  },
  inputs: {
    database: { status: "incomplete", gaps: [{ query: "cron-jobs", status: "no-privilege" }] },
    code: covered,
    "project-config": { status: "not-scanned", gaps: [] },
  },
  exposed_schemas: { values: ["public"], source: "flag" },
  findings: [
    {
      id: "0123456789abcdef",
      rule_id: "db.vault.secret",
      input: "database",
      severity: "needs-replacement",
      suppressed: "config",
      experimental: true,
      rule_digest: digest,
    },
  ],
  skipped: [
    { path: "vendor/a.ts", reason: "default-ignore" },
    { path: "vendor/b", reason: "submodule", commit: "0".repeat(40) },
  ],
};

const ref = { id: "0123456789abcdef", rule_id: "db.vault.secret" };
const compared = { baseline: "scanned", current: "scanned" };

const check = {
  schema_version: 1,
  tool: { name: "nightwell", version: "0.1.0" },
  result: "pass",
  fail_on: "needs-replacement",
  failing: [],
  baseline: { tool_version: "0.1.0", pack_version: "0.1.0", pack_digest: digest },
  pack: { version: "0.1.0", digest },
  inputs: { database: compared, code: compared, "project-config": compared },
  new: [],
  raised: [],
  pack_changed: [],
  unchanged: [ref],
  suppressed: [],
  resolved: [ref],
  not_compared: [{ ...ref, reason: "stale" }],
  experimental_rules: [],
  trusted_commit: "0".repeat(40),
  gate_changed: [{ change: "suppression-added", detail: "suppression 0 (rule db.vault.secret)" }],
  newly_skipped: [{ path: "web/a.ts", reason: "too-large" }],
  skipped_listed: { baseline: true, current: true },
  stale_suppressions: ["suppression 0 (id 0123456789abcdef)"],
};

export const samples = {
  report,
  snapshot,
  "rule-file": ruleFile,
  "pack-manifest": manifest,
  "external-pack-manifest": externalManifest,
  "code-pack": codePack,
  inventory,
  config,
  "score-definition": scoreDefinition,
  "plan-steps": planSteps,
  "plan-options": planOptions,
  "shim-index": shimIndex,
  "shim-output": shimOutput,
  baseline,
  check,
};
