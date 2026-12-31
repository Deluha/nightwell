// The closed shape of what the SARIF form writes: every key allowed is named, and any other fails.
// The published schema it must also satisfy is not kept here (its reuse terms are unclear):
// https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json
// (read 2026-12-29).
import { expect } from "vitest";

type Check = (value: unknown, at: string) => void;

const text: Check = (value, at) => {
  expect(typeof value, at).toBe("string");
};
const bool: Check = (value, at) => {
  expect(typeof value, at).toBe("boolean");
};
const count: Check = (value, at) => {
  expect(Number.isInteger(value) && (value as number) >= 0, at).toBe(true);
};
const positive: Check = (value, at) => {
  expect(Number.isInteger(value) && (value as number) >= 1, at).toBe(true);
};
const one =
  (...allowed: string[]): Check =>
  (value, at) => {
    expect(allowed, at).toContain(value);
  };
const list =
  (item: Check): Check =>
  (value, at) => {
    expect(Array.isArray(value), at).toBe(true);
    (value as unknown[]).forEach((entry, i) => {
      item(entry, `${at}/${i}`);
    });
  };

/** Keys ending in `?` may be left out. */
const object =
  (shape: Record<string, Check>): Check =>
  (value, at) => {
    expect(value !== null && typeof value === "object" && !Array.isArray(value), at).toBe(true);
    const got = value as Record<string, unknown>;
    const names = Object.keys(shape).map((key) => key.replace("?", ""));
    expect(
      Object.keys(got).filter((key) => !names.includes(key)),
      `${at}: unknown keys`,
    ).toEqual([]);
    for (const [key, check] of Object.entries(shape)) {
      const name = key.replace("?", "");
      if (name in got) check(got[name], `${at}/${name}`);
      else expect(key.endsWith("?"), `${at}/${name} is missing`).toBe(true);
    }
  };

const message = object({ text });
const level = one("none", "note", "warning");

const rule = object({
  id: text,
  shortDescription: message,
  fullDescription: message,
  help: object({ text, markdown: text }),
  "helpUri?": text,
  defaultConfiguration: object({ level }),
  properties: object({ tags: list(text) }),
});

const location = object({
  "physicalLocation?": object({
    artifactLocation: object({ uri: text, uriBaseId: one("%SRCROOT%") }),
    region: object({ startLine: positive, "startColumn?": positive }),
  }),
  "logicalLocations?": list(
    object({
      fullyQualifiedName: text,
      kind: one("namespace", "member", "function", "type", "comment", "resource"),
    }),
  ),
});

const result = object({
  ruleId: text,
  ruleIndex: count,
  level,
  "kind?": one("review"),
  "baselineState?": one("new", "updated", "unchanged", "absent"),
  message,
  "locations?": list(location),
  fingerprints: object({ "nightwell/v1": text }),
  partialFingerprints: object({ primaryLocationLineHash: text }),
  "properties?": object({ confidence: one("certain", "probable", "possible") }),
  "suppressions?": list(
    object({
      kind: one("inSource", "external"),
      status: one("accepted"),
      justification: text,
    }),
  ),
});

const notification = object({
  descriptor: object({ id: text, index: count }),
  level: one("note", "warning"),
  message,
});

const log = object({
  $schema: text,
  version: one("2.1.0"),
  runs: list(
    object({
      tool: object({
        driver: object({
          name: text,
          semanticVersion: text,
          informationUri: text,
          rules: list(rule),
          notifications: list(object({ id: text, shortDescription: message })),
          properties: object({ packVersion: text, packDigest: text }),
        }),
      }),
      columnKind: one("utf16CodeUnits"),
      invocations: list(
        object({ executionSuccessful: bool, toolExecutionNotifications: list(notification) }),
      ),
      results: list(result),
    }),
  ),
});

export interface SarifResult {
  ruleId: string;
  ruleIndex: number;
  level: string;
  kind?: string;
  baselineState?: string;
  message: { text: string };
  locations?: {
    physicalLocation?: { artifactLocation: { uri: string }; region: { startLine: number } };
    logicalLocations?: { fullyQualifiedName: string; kind: string }[];
  }[];
  fingerprints: Record<string, string>;
  partialFingerprints: Record<string, string>;
  suppressions?: { kind: string; justification: string }[];
}

export interface SarifRun {
  tool: {
    driver: {
      rules: {
        id: string;
        helpUri?: string;
        help: { markdown: string };
        properties: { tags: string[] };
      }[];
      notifications: { id: string }[];
    };
  };
  invocations: {
    executionSuccessful: boolean;
    toolExecutionNotifications: {
      descriptor: { id: string; index: number };
      message: { text: string };
    }[];
  }[];
  results: SarifResult[];
}

/** Parses a SARIF log, checks its shape and its index references, and returns its one run. */
export function sarifRun(source: string): SarifRun {
  const parsed = JSON.parse(source) as { runs: SarifRun[] };
  log(parsed, "");
  const [run, ...others] = parsed.runs;
  expect(others).toEqual([]);
  if (run === undefined) throw new Error("no run");
  const { rules, notifications } = run.tool.driver;
  expect(rules.map(({ id }) => id)).toEqual([...new Set(rules.map(({ id }) => id))].sort());
  for (const one of rules) expect(one.properties.tags.length).toBeLessThanOrEqual(10);
  for (const one of run.results) expect(rules[one.ruleIndex]?.id).toBe(one.ruleId);
  for (const { descriptor } of run.invocations[0]?.toolExecutionNotifications ?? []) {
    expect(notifications[descriptor.index]?.id).toBe(descriptor.id);
  }
  expect(source).not.toContain('"error"');
  expect(source).not.toContain("security-severity");
  return run;
}
