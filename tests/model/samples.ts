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
};
export const report = {
  schema_version: 1,
  tool: { name: "nightwell", version: "0.1.0" },
  pack: { version: "1", format_version: 1 },
  label: null,
  created_at: "2026-12-02T00:00:00Z",
  inputs: { database: "scanned", code: "not-provided", "project-config": "not-provided" },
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
    managed_schemas: ["auth"],
    exposed_schemas_default: ["public"],
    exposed_schemas_setting: "s.schemas",
  },
  files: ["auth.json"],
  changelog: [{ version: "1", added: ["db.auth.helper-call"], retired: [] }],
};
export const samples = {
  report,
  snapshot,
  "rule-file": ruleFile,
  "pack-manifest": manifest,
};
