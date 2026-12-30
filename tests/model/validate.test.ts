import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import {
  buildSchemas,
  DIGEST_PATTERN,
  EXTERNAL_FILE_PATTERN,
  HOSTED_REFERENCE_PATTERN,
  PACK_NAME_PATTERN,
  IGNORE_LINE_PATTERN,
  REASON_PATTERN,
  RULE_ID_PATTERN,
  SCHEMA_NAME_PATTERN,
  SCHEMA_NAMES,
  validate,
  validateDocument,
  VERSION_PATTERN,
  type SchemaName,
} from "../../src/model/index.ts";
import { CONFIG_PATH_PATTERN, MEMBER_PATTERN, PACK_LINE_PATTERN } from "../../src/model/rule.ts";
import { SHIM_MARKER_PATTERN, SHIM_OBJECT_PATTERN } from "../../src/model/shim.ts";
import { seededRandom } from "../collect/random.ts";
import { rule, samples } from "./samples.ts";

type Json = Record<string, unknown>;
const COUNT = 2000;
const schemas = buildSchemas("v0.0.0");

const STRINGS: Record<string, string[]> = {
  [RULE_ID_PATTERN]: ["db.auth.helper-call", "code.x-1.y2", "config.rest.exposed-routine"],
  [MEMBER_PATTERN]: ["from", "auth.*", "storage.from.upload"],
  [VERSION_PATTERN]: ["0.1.0", "1.20.300"],
  [HOSTED_REFERENCE_PATTERN]: ["none", "2026-12-10"],
  [PACK_LINE_PATTERN]: ["node_modules/", "*.map"],
  [CONFIG_PATH_PATTERN]: ["api.schemas", "functions.*"],
  "^\\d{4}-\\d{2}-\\d{2}$": ["2026-12-02", "1999-01-31"],
  "^[0-9a-f]{16}$": ["0123456789abcdef", "fedcba9876543210"],
  "^[a-z0-9-]+$": ["auth", "rest-2"],
  [DIGEST_PATTERN]: [`sha256:${"ab".repeat(32)}`],
  [REASON_PATTERN]: ["accepted for now", "x"],
  [SCHEMA_NAME_PATTERN]: ["public", "app_1"],
  [IGNORE_LINE_PATTERN]: ["generated/", "!keep.ts"],
  [PACK_NAME_PATTERN]: ["team-rules", "acme"],
  [EXTERNAL_FILE_PATTERN]: ["team.yaml", "sub/rules_1.yaml"],
  "^/[^\\r\\n]{0,199}$": ["/rest/v1", "/a b"],
  [SHIM_MARKER_PATTERN]: ["nightwell-shim:roles:1", "nightwell-shim:auth-helpers:123456"],
  "^https://": ["https://example.com/a"],
  "^([0-9a-f]{40}|[0-9a-f]{64})$": ["0".repeat(40), "a".repeat(64)],
  "^[a-z][a-z0-9-]{0,63}$": ["closure", "code-files"],
  [SHIM_OBJECT_PATTERN]: ["a_role", "a.f()", "a.g(boolean,pg_catalog.text)"],
};
const WORDS = ["a", "", "x y", "public", "select", "ünï", "a/b", "~0", "__proto__", "q\u0000z"];

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function generator(schema: Json, random: () => number) {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const defs = schema["$defs"] as Record<string, Json> | undefined;

  function make(node: Json, depth: number): unknown {
    const ref = node["$ref"];
    if (typeof ref === "string") {
      const target = defs?.[ref.slice("#/$defs/".length)];
      if (target === undefined) throw new Error("test: unresolved reference");
      return make(target, depth);
    }
    for (const key of ["oneOf", "anyOf"]) {
      const options = node[key] as Json[] | undefined;
      if (options === undefined) continue;
      // Past a few levels only leaves are chosen, so a matcher stays small.
      const leaves = options.filter((option) => {
        const properties = Object.keys((option["properties"] as Json | undefined) ?? {});
        return !properties.some((name) => ["all", "any", "not"].includes(name));
      });
      return make(pick(depth > 3 && leaves.length > 0 ? leaves : options), depth + 1);
    }
    if ("const" in node) return node["const"];
    if (Array.isArray(node["enum"])) return pick(node["enum"] as unknown[]);
    switch (node["type"]) {
      case "string":
        return typeof node["pattern"] === "string"
          ? pick(STRINGS[node["pattern"]] ?? [])
          : pick(WORDS);
      case "integer":
        return Number(node["minimum"] ?? 0) + Math.floor(random() * 1000);
      case "boolean":
        return random() < 0.5;
      case "null":
        return null;
      case "array": {
        const min = typeof node["minItems"] === "number" ? node["minItems"] : 0;
        const length = min + Math.floor(random() * 3);
        return Array.from({ length }, () => make(node["items"] as Json, depth + 1));
      }
      default:
        return makeObject(node, depth);
    }
  }

  function makeObject(node: Json, depth: number): Json {
    const properties = node["properties"] as Record<string, Json>;
    const required = new Set(node["required"] as string[]);
    const out: Json = {};
    for (const [key, sub] of Object.entries(properties)) {
      if (required.has(key) || random() < 0.5) out[key] = make(sub, depth + 1);
    }
    if ("if" in node) {
      const branch = validate(node["if"] as Json, out).length === 0 ? node["then"] : node["else"];
      // A schema may state only one of the two branches.
      const overrides = ((branch as Json | undefined)?.["properties"] ?? {}) as Record<
        string,
        Json
      >;
      for (const [key, sub] of Object.entries(overrides)) {
        // A branch that states only some members of an optional object adjusts it when present.
        const partial = sub["type"] === "object" && sub["required"] === undefined;
        const present = out[key];
        if (partial && isObject(present)) {
          for (const [inner, innerSub] of Object.entries(sub["properties"] as Record<string, Json>))
            present[inner] = make(innerSub, depth + 2);
        } else if (!partial) out[key] = make(sub, depth + 1);
      }
    }
    return out;
  }

  return { value: () => make(schema, 0), pick };
}

type Path = (string | number)[];

function nodes(value: unknown, path: Path = [], found: Path[] = []): Path[] {
  found.push(path);
  if (Array.isArray(value)) value.forEach((item, i) => nodes(item, [...path, i], found));
  else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) nodes(item, [...path, key], found);
  }
  return found;
}

function at(root: unknown, path: Path): unknown {
  return path.reduce<unknown>((node, key) => (node as Json)[key], root);
}

function mutate(doc: unknown, random: () => number): unknown {
  const copy = structuredClone(doc);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const target = pick(nodes(copy));
  const replacements: unknown[] = [
    "not-a-member",
    "!!",
    -1,
    false,
    null,
    2,
    {},
    [],
    "x",
    0.5,
    true,
  ];
  const kind = pick(["type", "extra", "missing", "enum", "pattern", "const"]);
  const node = at(copy, target);
  if (kind === "extra" && isObject(node)) node["zz_extra"] = 1;
  else if (kind === "missing" && isObject(node) && Object.keys(node).length > 0) {
    Reflect.deleteProperty(node, pick(Object.keys(node)));
  } else {
    const value = kind === "enum" ? "not-a-member" : kind === "pattern" ? "!!" : pick(replacements);
    if (target.length === 0) return value;
    const parent = at(copy, target.slice(0, -1)) as Json;
    parent[String(target[target.length - 1])] = value;
  }
  return copy;
}

describe.each(SCHEMA_NAMES)("validate against %s", (name: SchemaName) => {
  const schema = schemas[name] as Json;
  const ajv = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
  const agrees = (doc: unknown): boolean => (validate(schema, doc).length === 0) === ajv(doc);

  test("the committed sample is valid", () => {
    expect(validate(schema, samples[name])).toEqual([]);
    expect(validateDocument(name, samples[name])).toEqual([]);
  });

  test(`${COUNT} generated valid documents agree with ajv`, () => {
    const make = generator(schema, seededRandom(1)).value;
    for (let i = 0; i < COUNT; i++) {
      const doc = make();
      expect(ajv(doc), JSON.stringify(ajv.errors)).toBe(true);
      expect(validate(schema, doc)).toEqual([]);
    }
  });

  test(`${COUNT} single-mutation documents agree with ajv`, () => {
    const random = seededRandom(2);
    const make = generator(schema, random).value;
    let invalid = 0;
    for (let i = 0; i < COUNT; i++) {
      const doc = mutate(make(), random);
      if (!ajv(doc)) invalid++;
      expect(agrees(doc), JSON.stringify(doc).slice(0, 300)).toBe(true);
    }
    expect(invalid).toBeGreaterThan(COUNT / 3);
  });
});

describe("validate", () => {
  const schema = buildSchemas("v0.0.0")["rule-file"];

  test("problems are strings with JSON pointers and capped", () => {
    const problems = validate(schema, { schema_version: 2, family: 1, rules: [{}], extra: true });
    expect(problems.length).toBeGreaterThan(2);
    expect(problems.every((problem) => problem.startsWith("/"))).toBe(true);
    expect(problems.some((problem) => problem.startsWith("/rules/0: missing"))).toBe(true);
    expect(validate(schema, { rules: [{}, {}, {}] }, { maxProblems: 2 })).toHaveLength(2);
  });

  test("a pointer escapes its separators and never echoes a value", () => {
    const problems = validate(schema, { "a/b~": "secret-value" });
    expect(problems.some((problem) => problem.includes('"a~1b~0"'))).toBe(true);
    expect(problems.join("\n")).not.toContain("secret-value");
  });

  test("depth is capped without a stack overflow", () => {
    let deep: unknown = { "exposed-schema": true };
    for (let i = 0; i < 100_000; i++) deep = { not: deep };
    const doc = { schema_version: 1, family: "a", rules: [{ ...rule, match: deep }] };
    expect(validate(schema, { ...doc, rules: [rule] })).toEqual([]);
    expect(validate(schema, doc)).not.toEqual([]);
    expect(validate({ type: "array", items: { type: "array" } }, [[]], { maxDepth: 0 })).toEqual([
      "/0: nesting too deep",
    ]);
  });

  test("a cyclic value ends", () => {
    const cycle: Json = {};
    cycle["self"] = cycle;
    const open = { type: "object", properties: { self: { $ref: "#/$defs/N" } }, $defs: {} };
    open.$defs = { N: { type: "object", properties: { self: { $ref: "#/$defs/N" } } } };
    expect(validate(open, cycle).join()).toContain("nesting too deep");
  });

  test("an unknown keyword anywhere in a schema throws", () => {
    expect(() => validate({ type: "string", format: "date" }, "x")).toThrow(/format/);
    expect(() => validate({ properties: { a: { allOf: [] } } }, {})).toThrow(/allOf/);
    expect(() => validate({ additionalProperties: {} }, {})).toThrow(/additionalProperties/);
    expect(() => validate(7 as unknown as object, {})).toThrow(/object/);
    expect(() => validate({ $ref: "#/$defs/Missing" }, 1)).toThrow(/unresolved/);
  });

  test("a reference chain that never descends ends", () => {
    const loop = { $ref: "#/$defs/A", $defs: { A: { $ref: "#/$defs/A" } } };
    expect(validate(loop, 1).join()).toContain("reference chain too long");
  });

  test("the keywords behave as in JSON Schema", () => {
    expect(validate({ type: "number" }, 1.5)).toEqual([]);
    expect(validate({ type: "integer", minimum: 0 }, -1)).toHaveLength(1);
    expect(validate({ type: "integer" }, 1.5)).toHaveLength(1);
    expect(validate({ type: "string" }, undefined)).toHaveLength(1);
    expect(validate({ const: { a: [1] } }, { a: [1] })).toEqual([]);
    expect(validate({ const: { a: [1] } }, { a: [2] })).toHaveLength(1);
    expect(validate({ const: [1, 2] }, [1])).toHaveLength(1);
    expect(validate({ const: { a: 1 } }, { b: 1 })).toHaveLength(1);
    expect(validate({ enum: ["a", null] }, null)).toEqual([]);
    expect(validate({ anyOf: [{ type: "string" }, { type: "null" }] }, 1)).toHaveLength(1);
    expect(validate({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1)).toHaveLength(1);
    expect(validate({ type: "array", minItems: 1 }, [])).toHaveLength(1);
    expect(validate({ type: "object", required: ["a"] }, Object.create(null))).toHaveLength(1);
    expect(validate({ if: { type: "string" }, then: { minimum: 1 } }, "x")).toEqual([]);
    expect(validate({ if: { type: "string" }, else: { type: "null" } }, 3)).toHaveLength(1);
  });

  test("a document never reaches the regular expression cache", () => {
    const problems = validate({ type: "string", pattern: "^a+$" }, `${"a".repeat(100_000)}b`);
    expect(problems).toHaveLength(1);
  });

  test("validateDocument uses the model's schemas", () => {
    expect(validateDocument("pack-manifest", {})).not.toEqual([]);
  });
});

describe("the connection fields", () => {
  const closed = (
    name: "report" | "snapshot",
    mutate: (document: Record<string, unknown>) => void,
  ) => {
    const document = structuredClone(samples[name]) as Record<string, unknown>;
    mutate(document);
    return validateDocument(name, document);
  };

  test("a report needs a known tls state", () => {
    expect(closed("report", (d) => delete d["tls"])).not.toEqual([]);
    expect(closed("report", (d) => (d["tls"] = "maybe"))).not.toEqual([]);
    expect(closed("report", (d) => (d["tls"] = "unverified"))).toEqual([]);
  });

  test("a snapshot header needs a known tls state", () => {
    const header = (d: Record<string, unknown>) => d["header"] as Record<string, unknown>;
    expect(closed("snapshot", (d) => delete header(d)["tls"])).not.toEqual([]);
    expect(closed("snapshot", (d) => (header(d)["tls"] = "maybe"))).not.toEqual([]);
    expect(closed("snapshot", (d) => (header(d)["tls"] = "none"))).toEqual([]);
  });

  test("a report and a snapshot header need the four posture booleans", () => {
    const header = (d: Record<string, unknown>) => d["header"] as Record<string, unknown>;
    const role = (value: unknown) => value as Record<string, unknown>;
    expect(closed("report", (d) => delete d["connecting_role"])).not.toEqual([]);
    expect(closed("snapshot", (d) => delete header(d)["connecting_role"])).not.toEqual([]);
    expect(closed("report", (d) => delete role(d["connecting_role"])["can_write"])).not.toEqual([]);
    expect(closed("report", (d) => (role(d["connecting_role"])["superuser"] = "yes"))).not.toEqual(
      [],
    );
    expect(closed("report", (d) => (role(d["connecting_role"])["name"] = "x"))).not.toEqual([]);
    expect(closed("report", (d) => (role(d["connecting_role"])["superuser"] = true))).toEqual([]);
  });

  test("a manifest's connection section is closed and its hints name a known failure", () => {
    const connection = (d: Record<string, unknown>) =>
      (d["platform"] as Record<string, Record<string, unknown>>)["connection"] as Record<
        string,
        unknown
      >;
    const bad = structuredClone(samples["pack-manifest"]) as Record<string, unknown>;
    connection(bad)["hints"] = [{ failure: "nope", hosts: ["*"], message: "m" }];
    expect(validateDocument("pack-manifest", bad)).not.toEqual([]);
    connection(bad)["hints"] = [{ failure: "refused", hosts: ["*"], message: "m", extra: 1 }];
    expect(validateDocument("pack-manifest", bad)).not.toEqual([]);
    connection(bad)["hints"] = [{ failure: "refused", hosts: ["*"], message: "m" }];
    expect(validateDocument("pack-manifest", bad)).toEqual([]);
  });
});

test("a skipped submodule carries its commit, and nothing else does", () => {
  const submodule = { path: "vendor", reason: "submodule" };
  const commit = "a".repeat(40);
  const problems = (entry: object) =>
    validateDocument("baseline", { ...samples.baseline, skipped: [entry] });
  expect(problems({ ...submodule, commit })).toEqual([]);
  expect(problems({ ...submodule, commit: "a".repeat(64) })).toEqual([]);
  const refused = [
    submodule,
    { ...submodule, commit: "A".repeat(40) },
    { ...submodule, commit: "a".repeat(41) },
    { path: "a.ts", reason: "too-large", commit },
  ];
  for (const entry of refused) expect(problems(entry)).not.toEqual([]);
});
