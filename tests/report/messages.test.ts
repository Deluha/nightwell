import { expect, test } from "vitest";
import { loadCodeReport } from "../../scripts/lib/variants.ts";
import { loadRulePack } from "../../src/index.ts";
import type { Finding } from "../../src/model/finding.ts";
import { encodeForTerminal } from "../../src/report/encode.ts";
import { expectGolden } from "./golden.ts";
import { primaryReport } from "./primary.ts";

const first = (findings: readonly Finding[]): Map<string, Finding> => {
  const byRule = new Map<string, Finding>();
  for (const finding of [...findings].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!byRule.has(finding.rule_id)) byRule.set(finding.rule_id, finding);
  }
  return byRule;
};

const lines = (heading: string, byRule: Map<string, Finding>): string[] => [
  heading,
  ...[...byRule]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([rule, finding]) => `${rule}  ${encodeForTerminal(finding.message)}`),
];

// One message per rule, so a rewording is a visible change. The example is the finding with the
// smallest id; regenerate with NIGHTWELL_UPDATE_GOLDEN=1.
test("the messages of every rule match their golden file", { timeout: 60_000 }, async () => {
  const { findings } = primaryReport();
  const direct = first(findings.filter((finding) => finding.evidence.fact_source !== "transitive"));
  const derived = first(
    findings.filter((finding) => finding.evidence.fact_source === "transitive"),
  );
  // A snapshot holds no code: the other rules fire on the fixture's code and configuration.
  const joined = await loadCodeReport(loadRulePack());
  const code = first(joined.report.findings.filter((one) => one.location.input !== "database"));
  const ids = loadRulePack().rules.map((rule) => rule.id);
  expect([...direct.keys()].sort()).toEqual(ids.filter((id) => id.startsWith("db.")));
  expect([...code.keys()].sort()).toEqual(ids.filter((id) => !id.startsWith("db.")).sort());
  const text = [
    ...lines("Direct", direct),
    "",
    ...lines("Through a call", derived),
    "",
    ...lines("In code and configuration", code),
  ].join("\n");
  expectGolden("tests/golden/messages.txt", `${text}\n`);
});
