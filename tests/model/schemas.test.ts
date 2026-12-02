import { existsSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { buildSchemas, LENGTH_BUCKETS, schemaTag } from "../../src/model/index.ts";
import { finding, manifest, report, rule, ruleFile, samples, snapshot } from "./samples.ts";

const NAMES = ["report", "snapshot", "rule-file", "pack-manifest"] as const;
const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
const schemas = buildSchemas(schemaTag(packageJson.version));

function validator(name: (typeof NAMES)[number]) {
  return new Ajv2020({ strict: true, allErrors: true }).compile(schemas[name]);
}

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

  test("a placeholder token and a comment length carry one of the length buckets", () => {
    const validate = validator("snapshot");
    const withToken = (t: string, v: string) => ({
      ...snapshot,
      database_settings: [{ name: "n", database: null, value: { tokens: [{ t, v }] } }],
    });
    const subject = { kind: "table", schema: "s", name: "t", signature: null, parent: null };
    for (const bucket of LENGTH_BUCKETS) {
      expect(validate(withToken("redacted-string", bucket))).toBe(true);
      expect(validate(withToken("redacted-number", bucket))).toBe(true);
      expect(validate({ ...snapshot, comments: [{ on: subject, length_bucket: bucket }] })).toBe(
        true,
      );
    }
    for (const t of ["redacted-string", "redacted-number"]) {
      expect(validate(withToken(t, "secret-value"))).toBe(false);
      expect(validate(withToken(t, "8-32"))).toBe(false);
    }
    // Only a placeholder is a bucket; a kept string or an identifier holds its own text.
    expect(validate(withToken("kept-string", "anything"))).toBe(true);
    expect(validate(withToken("identifier", "anything"))).toBe(true);
    expect(validate({ ...snapshot, comments: [{ on: subject, length_bucket: "12" }] })).toBe(false);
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
