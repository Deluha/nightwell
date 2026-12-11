import { describe, expect, test } from "vitest";
import {
  analyze,
  ConfigurationError,
  loadRulePack,
  type AnalysisConfig,
  type CatalogSnapshot,
  type Config,
} from "../../src/index.ts";
import { emptySnapshot, routine } from "./build.ts";

const RULE = "db.auth.helper-call";
const pack = loadRulePack();

function snapshot(): CatalogSnapshot {
  const base = emptySnapshot();
  base.header.created_at = "2026-12-02T10:00:00.000Z";
  base.coverage = [{ query: "q", status: "complete", rows: 0, detail: null }];
  base.routines = [
    routine("app", "f", "begin return auth . uid ( ) ; end"),
    routine("app", "g", "begin return auth . uid ( ) ; end"),
  ];
  return base;
}

const plain = analyze(snapshot(), pack);
const [first, second] = plain.findings;
if (first === undefined || second === undefined)
  throw new Error("the test snapshot has no findings");

const configured = (
  config: Omit<Config, "schema_version">,
  today = "2026-12-11",
): AnalysisConfig => ({
  config: { schema_version: 1, ...config },
  path: "nightwell.config.json",
  digest: `sha256:${"0".repeat(64)}`,
  today,
});
const run = (config: AnalysisConfig) => analyze(snapshot(), pack, { config });

describe("analysis with a configuration", () => {
  test("without one the report holds config null and no finding carries a suppression", () => {
    expect(plain.config).toBeNull();
    expect(plain.findings.some((finding) => "suppression" in finding)).toBe(false);
    expect(plain.findings.map((finding) => finding.rule_id)).toContain(RULE);
  });

  test("a configuration that changes nothing leaves the findings as they are", () => {
    const report = run(configured({}));
    expect(report.findings).toEqual(plain.findings);
    expect(report.config).toEqual({
      path: "nightwell.config.json",
      digest: `sha256:${"0".repeat(64)}`,
      rules_off: [],
    });
  });

  test("a rule switched off produces no finding and is named in the report", () => {
    const report = run(configured({ rules_off: [{ rule: RULE, reason: "tracked elsewhere" }] }));
    expect(report.findings.some((finding) => finding.rule_id === RULE)).toBe(false);
    expect(report.rules.some((rule) => rule.id === RULE)).toBe(false);
    expect(report.config?.rules_off).toEqual([{ id: RULE, reason: "tracked elsewhere" }]);
  });

  test("a suppression by finding id marks the finding and keeps it", () => {
    const report = run(configured({ suppressions: [{ id: first.id, reason: "accepted" }] }));
    expect(report.findings).toHaveLength(plain.findings.length);
    const marked = report.findings.find((finding) => finding.id === first.id);
    expect(marked?.suppression).toEqual({ reason: "accepted", expires: null, expired: false });
    expect(
      report.findings.find((finding) => finding.id === second.id)?.suppression,
    ).toBeUndefined();
  });

  test("a suppression by rule and object matches the subject, and no other", () => {
    const report = run(
      configured({
        suppressions: [
          { rule: RULE, object: second.subject, reason: "accepted", expires: "2027-01-01" },
        ],
      }),
    );
    const marked = report.findings.filter((finding) => finding.suppression !== undefined);
    expect(marked.map((finding) => finding.id)).toEqual([second.id]);
    expect(marked[0]?.suppression).toEqual({
      reason: "accepted",
      expires: "2027-01-01",
      expired: false,
    });
    const other = run(
      configured({
        suppressions: [{ rule: "db.rest.exposed-routine", object: second.subject, reason: "x" }],
      }),
    );
    expect(other.findings.some((finding) => finding.suppression !== undefined)).toBe(false);
  });

  test("a suppression applies through its expires day; after it the finding is marked expired", () => {
    const suppressions = [{ id: first.id, reason: "accepted", expires: "2026-12-11" }];
    const last = run(configured({ suppressions }, "2026-12-11"));
    expect(last.findings.find((finding) => finding.id === first.id)?.suppression?.expired).toBe(
      false,
    );
    const after = run(configured({ suppressions }, "2026-12-12"));
    expect(after.findings).toHaveLength(plain.findings.length);
    expect(after.findings.find((finding) => finding.id === first.id)?.suppression).toEqual({
      reason: "accepted",
      expires: "2026-12-11",
      expired: true,
    });
  });

  test("the first matching suppression decides", () => {
    const report = run(
      configured({
        suppressions: [
          { id: first.id, reason: "one" },
          { rule: RULE, object: first.subject, reason: "two" },
        ],
      }),
    );
    expect(report.findings.find((finding) => finding.id === first.id)?.suppression?.reason).toBe(
      "one",
    );
  });

  test("an expired suppression gives way to a later one that has not expired", () => {
    const report = run(
      configured(
        {
          suppressions: [
            { id: first.id, reason: "old", expires: "2026-12-01" },
            { id: first.id, reason: "current", expires: "2027-01-01" },
          ],
        },
        "2026-12-11",
      ),
    );
    expect(report.findings.find((finding) => finding.id === first.id)?.suppression).toEqual({
      reason: "current",
      expires: "2027-01-01",
      expired: false,
    });
  });

  test("with every match expired, the first match applies and is marked expired", () => {
    const report = run(
      configured(
        {
          suppressions: [
            { id: first.id, reason: "older", expires: "2026-12-01" },
            { id: first.id, reason: "newer", expires: "2026-12-05" },
          ],
        },
        "2026-12-11",
      ),
    );
    expect(report.findings.find((finding) => finding.id === first.id)?.suppression).toEqual({
      reason: "older",
      expires: "2026-12-01",
      expired: true,
    });
  });

  test("the same input gives the same report", () => {
    const options = configured({ suppressions: [{ id: first.id, reason: "r" }] });
    expect(run(options)).toEqual(run(options));
  });

  test("a rule the pack lacks is a configuration error naming the entry", () => {
    expect(() =>
      run(configured({ rules_off: [{ rule: "db.no.such-rule", reason: "r" }] })),
    ).toThrow(ConfigurationError);
    expect(() =>
      run(
        configured({
          suppressions: [{ rule: "db.no.such-rule", object: first.subject, reason: "r" }],
        }),
      ),
    ).toThrow("suppressions entry 0");
  });
});
