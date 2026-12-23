import { describe, expect, test } from "vitest";
import {
  assertKnownRules,
  ConfigurationError,
  InputFormatError,
  MAX_CONFIG_BYTES,
  MAX_REASON_LENGTH,
} from "../../src/model/index.ts";
import { MAX_IGNORE_PATTERN_LENGTH, MAX_IGNORE_PATTERNS } from "../../src/model/config.ts";
import { parseConfig } from "../../src/model/parse.ts";
import { config } from "./samples.ts";

const parse = (value: unknown): ReturnType<typeof parseConfig> =>
  parseConfig(JSON.stringify(value));
const problemsOf = (text: string): string[] => {
  try {
    parseConfig(text);
  } catch (error) {
    if (error instanceof InputFormatError) return [error.message, ...error.problems];
    throw error;
  }
  return [];
};
const bad = (value: unknown): string[] => problemsOf(JSON.stringify(value));

describe("parseConfig", () => {
  test("accepts a full file and a file of the version alone", () => {
    expect(parse(config)).toEqual(config);
    expect(parse({ schema_version: 1 })).toEqual({ schema_version: 1 });
  });

  test.each(["rules", "db", "out", "connection", "paths", "severity", "snapshot"])(
    "a key that would set %s is a schema error",
    (key) => {
      const problems = bad({ ...config, [key]: "x" });
      expect(problems[0]).toBe("The configuration file does not match its schema.");
      expect(problems.join("\n")).toContain(`has an unknown property "${key}"`);
    },
  );

  test("ignore takes .gitignore lines, within the caps of the code scan", () => {
    const full = { schema_version: 1, ignore: ["generated/", "!generated/keep.ts", ""] };
    expect(parse(full)).toEqual(full);
    const long = "a".repeat(MAX_IGNORE_PATTERN_LENGTH + 1);
    for (const ignore of ["x", [1], [long], ["a\nb"]]) {
      expect(bad({ schema_version: 1, ignore })[0]).toContain("does not match its schema");
    }
    const many = Array.from({ length: MAX_IGNORE_PATTERNS + 1 }, () => "a");
    expect(bad({ schema_version: 1, ignore: many }).join("\n")).toContain("/ignore: holds more");
  });

  test("an unknown key inside an entry is a schema error", () => {
    expect(
      bad({ schema_version: 1, rules_off: [{ rule: "db.a.b", reason: "r", severity: "x" }] }),
    ).not.toEqual([]);
    expect(
      bad({ schema_version: 1, suppressions: [{ id: "0123456789abcdef", reason: "r", x: 1 }] }),
    ).not.toEqual([]);
  });

  test("the version must be 1", () => {
    expect(bad({ schema_version: 2 })).not.toEqual([]);
    expect(bad({})).not.toEqual([]);
  });

  test("a suppression names a finding id, or a rule and an object, never both or neither", () => {
    const object = { kind: "table", schema: "public", name: "t", signature: null, parent: null };
    const ok = (entry: unknown): boolean =>
      bad({ schema_version: 1, suppressions: [entry] }).length === 0;
    expect(ok({ id: "0123456789abcdef", reason: "r" })).toBe(true);
    expect(ok({ rule: "db.a.b", object, reason: "r" })).toBe(true);
    expect(ok({ id: "0123456789abcdef", rule: "db.a.b", object, reason: "r" })).toBe(false);
    expect(ok({ rule: "db.a.b", reason: "r" })).toBe(false);
    expect(ok({ rule: "db.a.b", object: { kind: "table", name: "t" }, reason: "r" })).toBe(false);
    expect(ok({ id: "not-an-id", reason: "r" })).toBe(false);
    expect(ok({ reason: "r" })).toBe(false);
  });

  test("a reason is required, not empty, not only spaces, one line and capped", () => {
    const withReason = (reason: unknown): string[] =>
      bad({ schema_version: 1, rules_off: [{ rule: "db.a.b", reason }] });
    expect(withReason("fine")).toEqual([]);
    expect(withReason("x".repeat(MAX_REASON_LENGTH))).toEqual([]);
    expect(withReason("x".repeat(MAX_REASON_LENGTH + 1))).not.toEqual([]);
    expect(withReason("")).not.toEqual([]);
    expect(withReason("   ")).not.toEqual([]);
    expect(withReason("two\nlines")).not.toEqual([]);
    expect(withReason(undefined)).not.toEqual([]);
    expect(
      bad({ schema_version: 1, suppressions: [{ id: "0123456789abcdef", reason: " " }] }),
    ).not.toEqual([]);
  });

  test("expires is a calendar day", () => {
    const withExpiry = (expires: unknown): string[] =>
      bad({ schema_version: 1, suppressions: [{ id: "0123456789abcdef", reason: "r", expires }] });
    expect(withExpiry("2027-02-28")).toEqual([]);
    expect(withExpiry("2028-02-29")).toEqual([]);
    for (const expires of ["2027-02-30", "2027-13-01", "2027-1-1", "tomorrow", 20270101, null]) {
      expect(withExpiry(expires), String(expires)).not.toEqual([]);
    }
  });

  test("the label, the schemas and the format follow the flags' rules", () => {
    expect(bad({ schema_version: 1, label: "x".repeat(201) })).not.toEqual([]);
    expect(bad({ schema_version: 1, label: "a\u0007b" })).not.toEqual([]);
    expect(bad({ schema_version: 1, label: 3 })).not.toEqual([]);
    expect(bad({ schema_version: 1, exposed_schemas: [] })).not.toEqual([]);
    expect(bad({ schema_version: 1, exposed_schemas: ["a b"] })).not.toEqual([]);
    expect(bad({ schema_version: 1, exposed_schemas: ["a", "b_1"] })).toEqual([]);
    expect(bad({ schema_version: 1, format: "html" })).not.toEqual([]);
    expect(bad({ schema_version: 1, format: "terminal" })).toEqual([]);
    expect(
      bad({ schema_version: 1, rules_off: [{ rule: "not a rule", reason: "r" }] }),
    ).not.toEqual([]);
  });

  test("a file over the cap, deep nesting and bad JSON fail with fixed wording", () => {
    const big = JSON.stringify({ schema_version: 1, label: "x".repeat(MAX_CONFIG_BYTES) });
    expect(problemsOf(big)[0]).toBe("The configuration file is larger than 64 KiB.");
    expect(problemsOf("[".repeat(100) + "]".repeat(100))[0]).toMatch(/nests deeper/);
    expect(problemsOf("{")[0]).toBe("The configuration file is not valid JSON.");
    expect(problemsOf("")[0]).toBe("The configuration file is not valid JSON.");
    expect(problemsOf("[]")).not.toEqual([]);
    expect(problemsOf("null")).not.toEqual([]);
  });

  test("hostile keys are unknown keys and change nothing", () => {
    const text = '{"schema_version":1,"__proto__":{"rules_off":[]},"constructor":{"x":1}}';
    expect(problemsOf(text).join("\n")).toContain('unknown property "__proto__"');
    expect(({} as Record<string, unknown>)["rules_off"]).toBeUndefined();
    const inside =
      '{"schema_version":1,"rules_off":[{"rule":"db.a.b","reason":"r","__proto__":1}]}';
    expect(problemsOf(inside)).not.toEqual([]);
  });

  test("a problem never repeats a value of the file", () => {
    const value = "postgresql://u@host/db";
    expect(bad({ schema_version: 1, format: value }).join("\n")).not.toContain("u@host");
  });
});

describe("assertKnownRules", () => {
  const known = ["db.a.b", "db.c.d"];
  test("accepts known rules and names the entry of an unknown one, not its value", () => {
    expect(() => {
      assertKnownRules(parse(config), ["db.auth.helper-call"]);
    }).not.toThrow();
    const off = parse({
      schema_version: 1,
      rules_off: [
        { rule: "db.a.b", reason: "r" },
        { rule: "db.x.y", reason: "r" },
      ],
    });
    expect(() => {
      assertKnownRules(off, known);
    }).toThrow(ConfigurationError);
    expect(() => {
      assertKnownRules(off, known);
    }).toThrow("rules_off entry 1");
    const object = { kind: "table", schema: null, name: "t", signature: null, parent: null };
    const suppressed = parse({
      schema_version: 1,
      suppressions: [
        { id: "0123456789abcdef", reason: "r" },
        { rule: "db.x.y", object, reason: "r" },
      ],
    });
    expect(() => {
      assertKnownRules(suppressed, known);
    }).toThrow("suppressions entry 1");
    expect(() => {
      assertKnownRules(suppressed, known);
    }).not.toThrow(/db\.x\.y/);
  });
});
