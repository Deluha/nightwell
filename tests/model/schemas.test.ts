import { existsSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { buildSchemas, schemaTag } from "../../src/model/index.ts";

const NAMES = ["report", "snapshot", "rule-file", "pack-manifest"] as const;
const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
const schemas = buildSchemas(schemaTag(packageJson.version));

function validator(name: (typeof NAMES)[number]) {
  return new Ajv2020({ strict: true, allErrors: true }).compile(schemas[name]);
}

const source = { url: "https://supabase.com/docs/x", read: "2026-12-02" };
const matcher = {
  all: [{ "in-schema": { exact: "auth" } }, { not: { extension: { glob: "p*" } } }],
};
const rule = {
  id: "db.auth.helper-call",
  title: "t",
  area: "auth",
  category: "function-call",
  severity: "needs-replacement",
  tie_kind: "open-source-service",
  status: "stable",
  since: "2026-12-02",
  verified: "2026-12-02",
  component: { name: "c", licence: "l" },
  rationale: "r",
  resolution: "s",
  message: "m",
  sources: [source],
  match: matcher,
};
const finding = {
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
const snapshot = {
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
const report = {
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
const ruleFile = { schema_version: 1, family: "auth", rules: [rule] };
const manifest = {
  schema_version: 1,
  pack_version: "1",
  pack_format_version: 1,
  verified_against: { cli: "1", images: [], sdk: [] },
  platform: { managed_schemas: ["auth"] },
  files: ["auth.json"],
  changelog: [{ version: "1", added: ["db.auth.helper-call"], retired: [] }],
};
const samples = {
  report,
  snapshot,
  "rule-file": ruleFile,
  "pack-manifest": manifest,
};

describe("schemas", () => {
  test.each(NAMES)("%s compiles in strict mode", (name) => {
    expect(() => validator(name)).not.toThrow();
  });

  test.each(NAMES)("the committed %s schema equals a fresh build", (name) => {
    const path = `schema/${name}.schema.json`;
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(schemas[name]);
  });

  test.each(NAMES)("%s carries its id", (name) => {
    expect(schemas[name]).toMatchObject({
      $id: `https://raw.githubusercontent.com/Deluha/nightwell/v0.1.0/schema/${name}.schema.json`,
    });
  });

  test.each(NAMES)("a minimal %s validates", (name) => {
    const validate = validator(name);
    expect(validate(samples[name]), JSON.stringify(validate.errors)).toBe(true);
  });

  test("a sample with an unknown enumeration value fails", () => {
    expect(validator("report")({ ...report, findings: [{ ...finding, severity: "bad" }] })).toBe(
      false,
    );
    expect(
      validator("snapshot")({
        ...snapshot,
        coverage: [{ query: "q", status: "bad", rows: 0, detail: null }],
      }),
    ).toBe(false);
    expect(validator("rule-file")({ ...ruleFile, rules: [{ ...rule, category: "bad" }] })).toBe(
      false,
    );
    expect(validator("report")({ ...report, inputs: { ...report.inputs, database: "bad" } })).toBe(
      false,
    );
  });

  test.each(NAMES)("an unknown key in %s fails", (name) => {
    expect(validator(name)({ ...samples[name], extra: 1 })).toBe(false);
  });

  test("a pack manifest with another format version fails", () => {
    expect(validator("pack-manifest")({ ...manifest, pack_format_version: 2 })).toBe(false);
    expect(validator("pack-manifest")({ ...manifest, schema_version: 2 })).toBe(false);
  });

  test("a rule id outside the pattern fails", () => {
    const validate = validator("rule-file");
    expect(validate({ ...ruleFile, rules: [{ ...rule, id: "auth.x" }] })).toBe(false);
    expect(validate({ ...ruleFile, rules: [{ ...rule, id: "db.Auth.x" }] })).toBe(false);
  });

  test("a matcher with two keys fails and a nested one validates", () => {
    const validate = validator("rule-file");
    const two = { ...rule, match: { "in-schema": { exact: "a" }, extension: { exact: "b" } } };
    expect(validate({ ...ruleFile, rules: [two] })).toBe(false);
    const nested = { ...rule, match: { any: [{ not: { not: { "exposed-schema": true } } }] } };
    expect(validate({ ...ruleFile, rules: [nested] })).toBe(true);
  });

  test("tie_kind is null exactly when the severity is portable", () => {
    const validate = validator("rule-file");
    const check = (severity: string, tieKind: string | null) =>
      validate({ ...ruleFile, rules: [{ ...rule, severity, tie_kind: tieKind }] });
    expect(check("portable", null)).toBe(true);
    expect(check("portable", "hosted-platform")).toBe(false);
    expect(check("needs-replacement", "hosted-platform")).toBe(true);
    expect(check("needs-redesign", null)).toBe(false);
  });
});

describe("schemaTag", () => {
  test("drops a prerelease suffix", () => {
    expect(schemaTag("0.1.0-dev.0")).toBe("v0.1.0");
    expect(schemaTag("1.2.3")).toBe("v1.2.3");
  });

  test("rejects a version that is not a release version", () => {
    expect(() => schemaTag("dev")).toThrow();
  });
});
