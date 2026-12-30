// No text read from outside becomes a CI workflow command when a report is written to a log.
import { describe, expect, test } from "vitest";
import { loadRulePack, render, type AuditReport } from "../../src/index.ts";
import { canonicalBytes, canonicalJson } from "../../src/model/canonical.ts";
import { OUTPUT_FORMATS } from "../../src/model/enumerations.ts";
import { renderAnnotations } from "../../src/report/annotations.ts";
import { renderCheckTerminal } from "../../src/report/check-terminal.ts";
import { encodeForTerminal, encodeWithin, encodeWithinMiddle } from "../../src/report/encode.ts";
import { listRules, renderListing } from "../../src/report/listings.ts";
import { renderPlanMarkdown } from "../../src/report/plan-markdown.ts";
import { renderPlanTerminal } from "../../src/report/plan-terminal.ts";
import { renderSarif } from "../../src/report/sarif.ts";
import { checkDocument, formsCheck } from "./forms.ts";
import { primaryReport } from "./primary.ts";

// The runner's two parsers, after actions/runner src/Runner.Common/ActionCommand.cs (read
// 2026-12-29), stricter in that any command name counts.
const isCommand = (line: string): boolean => {
  const trimmed = line.trimStart();
  return trimmed.startsWith("::") && trimmed.indexOf("::", 2) >= 0;
};
const isLegacyCommand = (line: string): boolean => {
  const at = line.indexOf("##[");
  return at >= 0 && line.indexOf("]", at) >= 0;
};
const commands = (text: string): string[] =>
  text.split(/\r\n|\r|\n/).filter((line) => isCommand(line) || isLegacyCommand(line));

const HOSTILE = [
  "##[add-mask]x",
  "##[stop-commands]t",
  "::add-mask::x",
  " ::stop-commands::t",
  `${"a".repeat(60)} ::add-mask::x ##[add-mask]x ${"b".repeat(60)}`,
];

/** The primary report with the value in each kind of field a scan fills. */
function carrying(value: string): AuditReport {
  const report = primaryReport();
  report.label = value;
  for (const finding of report.findings) {
    finding.subject.name = value;
    finding.evidence.path = [value, value];
    if (finding.location.input === "code") finding.location.file = value;
  }
  const [first] = report.findings;
  if (first === undefined) throw new Error("no finding");
  first.suppression = { reason: value, expires: "2026-01-01", expired: true };
  report.coverage.push({ query: value, status: "no-privilege", rows: 0, detail: value });
  for (const rule of report.rules) rule.title = rule.rationale = rule.resolution = value;
  for (const step of report.plan?.steps ?? []) step.title = step.summary = value;
  return report;
}

/** Every report and check form but annotations, at the narrowest width and the default. */
function forms(value: string): Record<string, string> {
  const report = carrying(value);
  const plan = report.plan;
  if (plan === undefined) throw new Error("no plan");
  const [finding] = report.findings;
  if (finding === undefined) throw new Error("no finding");
  const document = checkDocument({
    new: [finding],
    raised: [finding],
    pack_changed: [finding],
    gate_changed: [{ change: "rule-off-added", detail: value }],
    newly_skipped: [{ path: value, reason: "too-large" }],
    stale_suppressions: [value],
  });
  const pack = loadRulePack();
  const rules = pack.rules.map((rule) => ({ ...rule, title: value, component: rule.component }));
  const written: Record<string, string> = {
    "check json": canonicalJson(document),
    "check sarif": renderSarif(report, { ...formsCheck(), document }),
    "plan json": canonicalJson(plan),
    "rules list": renderListing(listRules({ ...pack, rules }), "terminal"),
    "rules json": renderListing(listRules({ ...pack, rules }), "json"),
  };
  for (const format of OUTPUT_FORMATS) {
    for (const width of [80, 100]) {
      for (const verbose of [false, true]) {
        const at = `${format} ${width} ${String(verbose)}`;
        const options = { width, verbose };
        written[at] = render(report, format, options);
        written[`check terminal ${at}`] = renderCheckTerminal(document, options);
        written[`plan terminal ${at}`] = renderPlanTerminal(report, plan, options);
        written[`plan markdown ${at}`] = renderPlanMarkdown(report, plan, options);
      }
    }
  }
  return written;
}

describe("CI workflow commands", () => {
  test.each(HOSTILE)("no line of any form is one: %s", { timeout: 60_000 }, (value) => {
    for (const [form, text] of Object.entries(forms(value))) {
      expect(commands(text), form).toEqual([]);
    }
  });

  test.each(HOSTILE)("annotations hold only their own commands: %s", (value) => {
    const report = carrying(value);
    const [finding] = report.findings;
    if (finding === undefined) throw new Error("no finding");
    const document = checkDocument({
      new: [finding],
      raised: [finding],
      pack_changed: [finding],
      gate_changed: [{ change: "rule-off-added", detail: value }],
      newly_skipped: [{ path: value, reason: "too-large" }],
    });
    const lines = renderAnnotations(report, document).split("\n");
    for (const line of lines) {
      expect(isLegacyCommand(line), line).toBe(false);
      if (isCommand(line)) expect(line).toMatch(/^::(error|warning|notice)( [^:]*)?::/);
    }
    expect(lines.filter(isCommand).length).toBeGreaterThan(0);
  });

  test("the encoder escapes both forms and leaves a cast and other brackets", () => {
    expect(encodeForTerminal("##[add-mask]x a##[y] ###[z]")).toBe(
      "##\\x5badd-mask]x a##\\x5by] ###\\x5bz]",
    );
    expect(encodeForTerminal("::a::b")).toBe("\\x3a:a::b");
    expect(encodeForTerminal(" \t::a")).toBe(" \\x09\\x3a:a");
    expect(encodeForTerminal("x\u00a0::a :::b")).toBe("x\u00a0\\x3a:a \\x3a::b");
    for (const plain of ["'a'::text", "a::b", "std::vector<int>", "#[x] # [y] text[]", ": :"]) {
      expect(encodeForTerminal(plain)).toBe(plain);
    }
  });

  test("a cut gives the pieces the whole text gives, at every position", () => {
    const text = "aaaaaaaaaa ##[x] ::b:: ##[y]cccccccccc ::d::e ##[";
    const whole = encodeForTerminal(text);
    for (let max = 1; max <= whole.length + 1; max++) {
      const end = encodeWithin(text, max);
      const middle = encodeWithinMiddle(text, max);
      const tailed = encodeWithinMiddle(text, max, " ::d::e ##[");
      for (const cut of [end, middle, tailed]) {
        expect(cut).not.toContain("##[");
        expect(commands(cut), `${max}`).toEqual([]);
      }
      if (max >= whole.length) continue;
      expect(whole.startsWith(end.slice(0, -1)), `${max}`).toBe(true);
      for (const cut of [middle, tailed]) {
        const [start = "", rest = ""] = cut.split("…");
        expect(whole.startsWith(start), `${max}`).toBe(true);
        expect(whole.endsWith(rest), `${max}`).toBe(true);
      }
    }
    // Each end of the middle cut falls on an escape that only the whole text's context gives.
    expect(encodeWithinMiddle(`##[${"a".repeat(40)} ::b`, 20)).toMatch(/^##\\x5ba*…a* \\x3a:b$/);
  });

  test("canonical JSON breaks the legacy form and parses back equal", () => {
    const value = { "##[key]": ["##[add-mask]x", "###[y]", "'a'::text", "::z"] };
    const text = canonicalJson(value);
    expect(text).not.toContain("##[");
    expect(text).toContain("##\\u005badd-mask]x");
    expect(commands(text)).toEqual([]);
    expect(JSON.parse(text)).toEqual(value);
    expect(canonicalBytes(value)).toBe(Buffer.byteLength(text, "utf8"));
  });
});
