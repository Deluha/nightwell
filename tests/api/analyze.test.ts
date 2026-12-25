import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import {
  analyze,
  loadRulePack,
  type CatalogSnapshot,
  type Matcher,
  type Rule,
  type RulePack,
} from "../../src/index.ts";
import { NOT_ASSESSED } from "../../src/model/report.ts";
import { emptySnapshot, NO_DIGEST, routine, toks } from "../engine/build.ts";

const SETTING = "s.schemas";
const rule = (id: string, match: Matcher): Rule => ({
  id,
  title: `title of ${id}`,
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
  message: "{subject} calls {matched}",
  sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
  match,
});
const pack: RulePack = {
  manifest: {
    schema_version: 1,
    pack_version: "0.1.0",
    pack_format_version: 1,
    verified_against: { cli: "1", images: [], sdk: [] },
    platform: {
      connection: { password_placeholders: [], platform_hosts: [], hints: [] },
      managed_schemas: ["auth"],
      tooling_schemas: [],
      signature: { schemas: [], roles: [] },
      exposed_schemas_default: ["public", "web"],
      exposed_schemas_setting: SETTING,
      hosted_reference: "none",
    },
    files: [],
    changelog: [],
  },
  rules: [
    rule("db.auth.fires", { "calls-routine": { exact: "auth.uid" } }),
    rule("db.auth.silent", { "calls-routine": { exact: "auth.nothing" } }),
    rule("db.rest.exposed", { "exposed-schema": true }),
  ],
  digest: NO_DIGEST,
  external: [],
};

function snapshot(): CatalogSnapshot {
  const base = emptySnapshot();
  base.header.created_at = "2026-12-02T10:00:00.000Z";
  base.coverage = [{ query: "q", status: "complete", rows: 1, detail: null }];
  base.routines = [routine("app", "f", "begin return auth . uid ( ) ; end")];
  return base;
}

describe("analyze", () => {
  test("builds the report from the snapshot and the pack", () => {
    const report = analyze(snapshot(), pack);
    expect(report).toMatchObject({
      schema_version: 1,
      tool: { name: "nightwell" },
      pack: { version: "0.1.0", format_version: 1 },
      label: null,
      created_at: "2026-12-02T10:00:00.000Z",
      inputs: { database: "scanned", code: "not-provided", "project-config": "not-provided" },
      coverage: [{ query: "q", status: "complete", rows: 1, detail: null }],
      not_assessed: [...NOT_ASSESSED],
    });
    expect(report.findings.map((f) => [f.rule_id, f.subject.name])).toEqual([
      ["db.auth.fires", "f"],
    ]);
    expect(report.rules.map((r) => r.id)).toEqual(["db.auth.fires"]);
    expect(report.rules[0]).toEqual({
      id: "db.auth.fires",
      pack: "built-in",
      title: "title of db.auth.fires",
      status: "stable",
      since: "0.1.0",
      rationale: "r",
      resolution: "s",
      component: { name: "c", licence: "l" },
    });
  });

  test("the input is incomplete when any coverage entry is not complete", () => {
    const partial = snapshot();
    partial.coverage.push({ query: "p", status: "no-privilege", rows: 0, detail: null });
    const report = analyze(partial, pack);
    expect(report.inputs.database).toBe("incomplete");
    expect(report.coverage).toHaveLength(2);
  });

  test("does not change the snapshot or the pack", () => {
    const input = snapshot();
    const copy = structuredClone(input);
    analyze(input, pack);
    expect(input).toEqual(copy);
  });

  describe("the exposed schemas", () => {
    const withRoleSetting = (value: string, name = SETTING): CatalogSnapshot => {
      const s = snapshot();
      s.roles = [
        {
          name: "r",
          superuser: false,
          bypass_rls: false,
          can_login: true,
          member_of: [],
          settings: [{ name, database: null, value: { tokens: [{ t: "kept-string", v: value }] } }],
        },
      ];
      return s;
    };
    const withDatabaseSetting = (value: Parameters<typeof toks>[0]): CatalogSnapshot => {
      const s = snapshot();
      s.database_settings = [{ name: SETTING, database: null, value: toks(value) }];
      return s;
    };

    test("a flag wins over a setting and the default", () => {
      expect(
        analyze(withRoleSetting("a,b"), pack, { exposedSchemas: ["x"] }).exposed_schemas,
      ).toEqual({
        values: ["x"],
        source: "flag",
      });
    });

    test("a kept setting is split on commas and trimmed", () => {
      expect(analyze(withRoleSetting("a , b,,c"), pack).exposed_schemas).toEqual({
        values: ["a", "b", "c"],
        source: "setting",
      });
      expect(analyze(withDatabaseSetting("S:db1,db2"), pack).exposed_schemas).toEqual({
        values: ["db1", "db2"],
        source: "setting",
      });
    });

    test("a role setting comes before a database setting", () => {
      const both = withRoleSetting("fromrole");
      both.database_settings = [{ name: SETTING, database: null, value: toks("S:fromdb") }];
      expect(analyze(both, pack).exposed_schemas?.values).toEqual(["fromrole"]);
    });

    test("the default is assumed when no usable setting exists", () => {
      const assumed = { values: ["public", "web"], source: "assumed" };
      expect(analyze(snapshot(), pack).exposed_schemas).toEqual(assumed);
      expect(analyze(withRoleSetting("a", "other.setting"), pack).exposed_schemas).toEqual(assumed);
      expect(analyze(withDatabaseSetting("R:8-31"), pack).exposed_schemas).toEqual(assumed);
      expect(analyze(withDatabaseSetting("S:a S:b"), pack).exposed_schemas).toEqual(assumed);
      expect(analyze(withRoleSetting(" , "), pack).exposed_schemas).toEqual(assumed);
    });
  });
});

describe("analyze: finding ids", () => {
  const real = loadRulePack();

  test("a grant from two grantors and a setting in two scopes give one finding each", () => {
    const input = emptySnapshot();
    const grant = {
      on: "function" as const,
      schema: "public",
      name: "f",
      signature: "",
      grantee: "anon",
      privilege: "EXECUTE",
      grantable: false,
    };
    input.grants = [
      { ...grant, grantor: "first" },
      { ...grant, grantor: "second" },
    ];
    const setting = { name: "pgrst.db_pre_request", value: toks("R:1-7") };
    input.roles = [
      {
        name: "authenticator",
        superuser: false,
        bypass_rls: false,
        can_login: true,
        member_of: [],
        settings: [
          { ...setting, database: null },
          { ...setting, database: "postgres" },
        ],
      },
    ];
    const { findings } = analyze(input, real);
    const ids = findings.map((finding) => finding.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(findings.map((finding) => finding.rule_id).sort()).toEqual([
      "db.rest.pgrst-role-setting",
      "db.roles.grant-to-api-role",
    ]);
  });
});

test("without a snapshot the report says no database was given and passes its schema", () => {
  const config = {
    schema_version: 1 as const,
    exposed_schemas: ["web"],
    rules_off: [{ rule: "db.auth.fires", reason: "r" }],
  };
  const report = analyze(null, pack, {
    exposedSchemas: config.exposed_schemas,
    config: { config, path: "nightwell.config.json", digest: NO_DIGEST, today: "2026-12-23" },
  });
  expect(report).toMatchObject({
    tls: null,
    connecting_role: null,
    platform: null,
    exposed_schemas: null,
    inputs: { database: "not-provided", code: "not-provided", "project-config": "not-provided" },
    coverage: [],
    rules: [],
    findings: [],
    config: { digest: NO_DIGEST, rules_off: [{ id: "db.auth.fires", reason: "r" }] },
  });
  expect(Date.parse(report.created_at)).not.toBeNaN();
  const schema = JSON.parse(readFileSync("schema/report.schema.json", "utf8")) as object;
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
  expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
});
