// The SARIF form: its shape, levels, locations, fingerprints, limits and hostile values.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { loadCodeReport } from "../../scripts/lib/variants.ts";
import { analyze, loadRulePack, render, type AuditReport } from "../../src/index.ts";
import { SEVERITIES } from "../../src/model/enumerations.ts";
import type { Finding } from "../../src/model/finding.ts";
import { validateDocument } from "../../src/model/validate.ts";
import { MAX_SARIF_RESULTS, renderSarif, sarifLeftOut } from "../../src/report/sarif.ts";
import { inCode, inDatabase, suppressed } from "../gate/build.ts";
import { checkDocument, formsCheck, formsReport, found, PACK } from "./forms.ts";
import { expectGolden } from "./golden.ts";
import { primaryReport } from "./primary.ts";
import { sarifRun, type SarifRun } from "./sarif-shape.ts";

let joined: AuditReport;
let codeOnly: AuditReport;
beforeAll(async () => {
  const pack = loadRulePack();
  joined = (await loadCodeReport(pack)).report;
  codeOnly = (await loadCodeReport(pack, false)).report;
}, 60_000);

const canaries = (
  JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as { canaries: { value: string }[] }
).canaries.map(({ value }) => value);

function incomplete(): AuditReport {
  const report = primaryReport();
  report.inputs.database = "incomplete";
  report.coverage = [
    ...report.coverage,
    { query: "relations", status: "no-privilege", rows: 0, detail: "permission denied" },
  ];
  return report;
}

const byName = (run: SarifRun, id: string) =>
  run.results.find((one) => one.fingerprints["nightwell/v1"] === id);
const notified = (run: SarifRun) =>
  run.invocations[0]?.toolExecutionNotifications.map(({ descriptor }) => descriptor.id) ?? [];

describe("the SARIF form", () => {
  test.each([
    ["primary", () => primaryReport()],
    ["fixture", () => joined],
    ["code-only", () => codeOnly],
    ["nothing-scanned", () => analyze(null, loadRulePack())],
    ["incomplete", incomplete],
  ] as [string, () => AuditReport][])("has the closed shape: %s", (_name, make) => {
    const report = make();
    const text = render(report, "sarif");
    expect(render(report, "sarif", { color: true, width: 20, verbose: true })).toBe(text);
    const run = sarifRun(text);
    const ties = report.findings.filter(({ severity }) => severity !== "portable");
    const ids = run.results.map((one) => one.fingerprints["nightwell/v1"]);
    expect(ids).toEqual(ties.map(({ id }) => id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const one of run.results) {
      expect(one.partialFingerprints["primaryLocationLineHash"]).toBe(
        one.fingerprints["nightwell/v1"],
      );
      expect(one.baselineState).toBeUndefined();
    }
    expect(run.invocations[0]?.executionSuccessful).toBe(true);
    for (const value of canaries) expect(text).not.toContain(value);
    expect(text).not.toContain("permission denied");
  });

  test("notes gaps, inputs not scanned and the portable findings left out", () => {
    const run = sarifRun(render(incomplete(), "sarif"));
    expect(notified(run)).toContain("coverage-gap");
    expect(notified(run)).toContain("input-not-scanned");
    expect(notified(sarifRun(render(formsReport(), "sarif")))).toContain("portable-left-out");
  });

  test("says how every class of a comparison stands to the baseline", () => {
    expect(validateDocument("check", checkDocument())).toEqual([]);
    const text = renderSarif(formsReport(), formsCheck());
    expectGolden("tests/golden/sarif-check.txt", text);
    const run = sarifRun(text);
    expect(byName(run, found.fresh.id)).toMatchObject({ baselineState: "new", level: "warning" });
    expect(byName(run, found.raised.id)).toMatchObject({ baselineState: "updated", level: "note" });
    expect(byName(run, found.changed.id)?.baselineState).toBe("updated");
    expect(byName(run, found.same.id)?.baselineState).toBe("unchanged");
    expect(byName(run, found.expired.id)?.suppressions).toBeUndefined();
    expect(byName(run, found.inline.id)?.suppressions?.[0]?.kind).toBe("inSource");
    expect(byName(run, found.external.id)?.suppressions?.[0]?.kind).toBe("external");
    for (const one of [found.trial, found.possible]) {
      expect(byName(run, one.id)).toMatchObject({ kind: "review", level: "none" });
    }
    const gone = byName(run, "00000000000000aa");
    expect(gone).toMatchObject({ baselineState: "absent", ruleId: "db.t.a" });
    expect(gone?.locations).toBeUndefined();
    expect(byName(run, found.free.id)).toBeUndefined();

    const all = sarifRun(renderSarif(formsReport(), formsCheck({ fail_on: "portable" })));
    expect(byName(all, found.free.id)).toMatchObject({ level: "note", baselineState: "new" });
    expect(notified(all)).not.toContain("portable-left-out");
  });

  test("gives files a relative address and database objects a logical one", () => {
    const run = sarifRun(renderSarif(formsReport(), formsCheck()));
    const at = (one: Finding) => byName(run, one.id)?.locations?.[0];
    expect(at(found.raised)?.physicalLocation).toMatchObject({
      artifactLocation: { uri: "web/app.ts" },
      region: { startLine: 3, startColumn: 1 },
    });
    expect(at(found.changed)?.physicalLocation?.region).toEqual({ startLine: 1 });
    expect(at(found.same)?.logicalLocations).toEqual([
      { fullyQualifiedName: "public.same", kind: "resource" },
    ]);
  });

  test.each([
    ["./a b/c#d?.ts", "a%20b/c%23d%3F.ts"],
    ["a//./b.ts", "a/b.ts"],
    ["../secret", null],
    ["a/../../b", null],
    ["a\\..\\b", null],
    ["/etc/passwd", null],
    ["\\\\host\\share", null],
    ["C:\\x", null],
    ["c:x", null],
    ["a\u0000b", null],
    ["a\ud800b", null],
    [".", null],
  ])("addresses %j as %j", (file, uri) => {
    const run = sarifRun(render(formsReport([inCode("code.t.a", file)]), "sarif"));
    const location = run.results[0]?.locations?.[0];
    expect(location?.physicalLocation?.artifactLocation.uri ?? null).toBe(uri);
    expect(location?.logicalLocations === undefined).toBe(uri !== null);
  });

  test("encodes hostile values in every field", () => {
    const hostile = "::error::x %0A::y\r##[error]z\n[a](javascript:alert(1)) \u001b‮\u0000\ud800";
    const finding: Finding = {
      ...suppressed(inDatabase("db.t.a", hostile)),
      sources: [
        { url: "javascript:alert(1)", read: hostile },
        { url: "https://example.com/a)b", read: "2026-12-29" },
      ],
    };
    finding.suppression = { reason: hostile, expires: null, expired: false };
    const report = formsReport([finding], {
      coverage: [{ query: hostile, status: "no-privilege", rows: 0, detail: hostile }],
    });
    const [summary] = report.rules;
    if (summary === undefined) throw new Error("no rule");
    report.rules = [{ ...summary, title: hostile, rationale: hostile, resolution: hostile }];
    const text = render(report, "sarif");
    const run = sarifRun(text);
    const [rule] = run.tool.driver.rules;
    expect(rule?.helpUri).toBe("https://example.com/a)b");
    expect(rule?.help.markdown).not.toMatch(/(?<!\\)\]\(javascript:/);
    // Once parsed, no string holds a control character other than the line ends of the help texts.
    JSON.parse(text, (_key, value: unknown) => {
      if (typeof value === "string") expect(value).not.toMatch(/[^\P{Cc}\n]|\p{Surrogate}/u);
      return value;
    });
    expect(text).not.toMatch(/\p{Bidi_Control}/u);
    // No bracket is left that a viewer would read as an embedded link.
    expect(run.results[0]?.message.text).not.toMatch(/(?<!\\)\[/);
  });

  test("a backslash in a name does not take the escape away from a bracket", () => {
    const report = formsReport([inDatabase("db.t.a", String.raw`\[a\](https://example.com)`)]);
    const text = sarifRun(render(report, "sarif")).results[0]?.message.text;
    expect(text).toContain(String.raw`\\\[a\\\](https://example.com)`);
  });

  test("leaves brackets readable where no embedded link can be read", () => {
    const plain = formsReport([inDatabase("db.t.a", "public.t.text[] [project_ref]")]);
    expect(sarifRun(render(plain, "sarif")).results[0]?.message.text).toContain(
      "text[] [project_ref]",
    );
  });

  test("shows no canary that a report does not hold", () => {
    const text = renderSarif(formsReport(), formsCheck());
    for (const value of canaries) expect(text).not.toContain(value);
  });

  const many = (count: number): Finding[] =>
    Array.from({ length: count }, (_, i) => inDatabase("db.t.a", `t${i}`));

  test("holds the limit, and one over leaves one out", () => {
    const at = formsReport(many(MAX_SARIF_RESULTS));
    expect(sarifLeftOut(at)).toBe(0);
    const full = sarifRun(render(at, "sarif"));
    expect(full.results).toHaveLength(MAX_SARIF_RESULTS);
    expect(notified(full)).not.toContain("results-left-out");

    const hard = inDatabase("db.t.hard", "hard", "needs-redesign");
    const findings = [...many(MAX_SARIF_RESULTS - 1), hard, inDatabase("db.t.a", "fresh")];
    const over = formsReport(findings);
    expect(sarifLeftOut(over)).toBe(1);
    const cut = sarifRun(render(over, "sarif"));
    expect(cut.results).toHaveLength(MAX_SARIF_RESULTS);
    expect(notified(cut)).toContain("results-left-out");
    expect(cut.results[0]?.fingerprints["nightwell/v1"]).toBe(hard.id);

    const fresh = findings.at(-1) as Finding;
    const check = formsCheck({ new: [fresh], resolved: [] });
    const first = sarifRun(renderSarif(over, check));
    expect(first.results[0]?.fingerprints["nightwell/v1"]).toBe(fresh.id);
  }, 120_000);

  test("keeps the report's order when nothing is left out", () => {
    const run = sarifRun(renderSarif(formsReport(), formsCheck({ resolved: [] })));
    expect(run.results.map((one) => one.fingerprints["nightwell/v1"])).toEqual(
      formsReport()
        .findings.filter(({ severity }) => severity !== SEVERITIES[0])
        .map(({ id }) => id),
    );
  });

  test("describes a rule of a resolved entry that the pack no longer has", () => {
    const check = formsCheck({ resolved: [{ id: "00000000000000bb", rule_id: "db.t.retired" }] });
    const run = sarifRun(renderSarif(formsReport([]), check));
    expect(run.tool.driver.rules.map(({ id }) => id)).toEqual(["db.t.retired"]);
    expect(PACK.rules.map(({ id }) => id)).not.toContain("db.t.retired");
  });
});

describe("results that ask for review only", () => {
  const levels = (findings: Finding[], over: Parameters<typeof formsCheck>[0]) =>
    sarifRun(renderSarif(formsReport(findings), formsCheck(over))).results.map((result) => [
      result.kind,
      result.level,
    ]);
  const none = { new: [], raised: [], pack_changed: [], unchanged: [], resolved: [] };

  test("a resolved entry of an experimental rule", () => {
    const resolved = [{ id: "00000000000000aa", rule_id: "db.t.trial" }];
    expect(levels([], { ...none, resolved })).toEqual([["review", "none"]]);
  });

  test("a suppressed finding of an experimental rule, or of possible confidence", () => {
    const findings = [suppressed(found.trial), suppressed(found.possible)];
    expect(levels(findings, { ...none, unchanged: findings })).toEqual([
      ["review", "none"],
      ["review", "none"],
    ]);
  });
});
