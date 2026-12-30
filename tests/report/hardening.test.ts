// The report forms on long, marker-led and state-dependent values.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { loadCodeReport } from "../../scripts/lib/variants.ts";
import { analyze, loadRulePack, render, type AuditReport } from "../../src/index.ts";
import { markdownLink } from "../../src/report/markdown-encode.ts";
import { list, paragraph, textInline } from "../../src/report/document.ts";
import { markdownBlocks } from "../../src/report/markdown.ts";
import { renderPlanMarkdown } from "../../src/report/plan-markdown.ts";
import { primaryReport } from "./primary.ts";

const markdown = (report: AuditReport): string => render(report, "markdown", { verbose: true });

let joined: AuditReport;
beforeAll(async () => {
  joined = (await loadCodeReport(loadRulePack())).report;
}, 60_000);

/** The primary report with one value in a prose field and in every kind of code field. */
function carrying(value: string): AuditReport {
  const report = primaryReport();
  const [first] = report.findings;
  const [step] = report.plan?.steps ?? [];
  const rule = report.rules.find(({ id }) => id === first?.rule_id);
  if (first === undefined || step === undefined || rule === undefined) throw new Error("empty");
  rule.rationale = value;
  step.summary = value;
  first.subject.name = value;
  first.evidence.path = [value];
  first.suppression = { reason: value, expires: "2026-01-01", expired: true };
  return report;
}

describe("a very long value", () => {
  test.each([
    ["one word", "a".repeat(200_000)],
    ["backslashes", "\\".repeat(200_000)],
    ["backticks", "`".repeat(200_000)],
    ["pipes", "|".repeat(200_000)],
    ["www.", "www.".repeat(50_000)],
    ["at signs", "@".repeat(200_000)],
  ])("is rendered in linear time: %s", { timeout: 60_000 }, (_, value) => {
    const report = carrying(value);
    for (const format of ["terminal", "json", "markdown", "html"] as const) {
      const start = performance.now();
      render(report, format, { verbose: true });
      expect(performance.now() - start, format).toBeLessThan(2000);
    }
  });
});

describe("character references", () => {
  test("show literally in Markdown prose, the plan alone included", () => {
    const report = carrying("zzMARK &commat;x &rlm; &lt;b&gt;");
    if (report.plan === undefined) throw new Error("no plan");
    for (const text of [markdown(report), renderPlanMarkdown(report, report.plan)]) {
      const lines = text.split("\n").filter((line) => line.includes("zzMARK"));
      expect(lines.length).toBeGreaterThan(0);
      // Outside a code span every `&` is escaped.
      for (const line of lines.map((one) => one.replace(/`[^`]*`/g, ""))) {
        expect(line).not.toMatch(/(?<!\\)&/);
      }
      expect(text).toContain("zzMARK \\&commat;x \\&rlm; \\&lt;b\\&gt;");
    }
  });
});

test("a link with a blank label shows its address", () => {
  expect(markdownLink(" ", "https://example.com/")).toBe("<https://example.com/>");
});

test("a character reference in a link's address stays part of the address", () => {
  const url = "https://example.com/?a=1&copy=2";
  expect(markdownLink("page", url)).toBe("[page](<https://example.com/?a=1&amp;copy=2>)");
  expect(markdownLink(url, url)).toBe(`[\`${url}\`](<https://example.com/?a=1&amp;copy=2>)`);
  const plain = "https://example.com/a";
  expect(markdownLink(plain, plain)).toBe(`<${plain}>`);
});

test("an @ in the path of an address leaves it a link", () => {
  const url = "https://example.com/npm/@scope/name?to=a@b";
  expect(markdownLink("page", url)).toBe(`[page](<${url}>)`);
});

test("a blank value makes no empty item, paragraph, heading or bold, and no item goes missing", () => {
  const blank = textInline("   ");
  const text = markdownBlocks(
    [
      paragraph(textInline("above")),
      paragraph(blank),
      list([
        { content: [textInline("")] },
        { content: [blank], items: [{ content: [textInline("below")] }] },
      ]),
      { kind: "heading", level: 3, title: [blank] },
      { kind: "steps", steps: [{ title: [textInline("")], items: [{ content: [blank] }] }] },
    ],
    {},
  );
  expect(text.split("\n").filter((line) => line !== "")).toEqual([
    "above",
    "- (empty)",
    "- (empty)",
    "  - below",
    "### (empty)",
    "- [ ] **(empty)**",
    "  - (empty)",
  ]);
});

describe("a block marker at the start of prose", () => {
  const MARKERS = ["- ", "+ ", "* ", "1. ", "1) ", "# ", "> ", "---", "===", "~~~", "    ", "\t"];

  const planned = (title: string, value: string): AuditReport => {
    const report = primaryReport();
    const [step] = report.plan?.steps ?? [];
    const [kind] = report.plan?.options[0]?.kinds ?? [];
    if (report.plan === undefined || step === undefined || kind === undefined) {
      throw new Error("no plan");
    }
    step.title = title;
    step.summary = value;
    kind.title = value;
    report.not_assessed = [value];
    return report;
  };
  const written = (report: AuditReport): string[] => {
    if (report.plan === undefined) throw new Error("no plan");
    return [markdown(report), renderPlanMarkdown(report, report.plan)];
  };
  /** A title that is not blank and neither starts nor ends with white space stays bold. */
  const BOLD = /^- \[ \] \*\*(?!\s).+(?<!\s)\*\*$/;

  test.each([...MARKERS, "  - ", "a\n\n# "])("stays text: %j", (marker) => {
    const value = `${marker}zzMARK`;
    for (const text of written(planned(`${value} title  `, value))) {
      const lines = text.split("\n").filter((line) => line.includes("zzMARK"));
      const prose = lines.filter((line) => !/^- \[ \] \*\*/.test(line));
      expect(prose.length).toBeGreaterThan(1);
      for (const line of prose) {
        const content = line.replace(/^(?: {2})*- /, "");
        expect(content, line).not.toMatch(/^(?:[-+*#>=~]|\d+[.)](?: |$)| |\t)/);
      }
      const titles = lines.filter((line) => !prose.includes(line));
      expect(titles).toHaveLength(1);
      expect(titles[0]).toMatch(BOLD);
    }
  });

  test.each(["", "   "])("is not made by a blank value: %j", (value) => {
    for (const text of written(planned(value, value))) {
      const lines = text.split("\n");
      // A marker or an underline alone on a line.
      expect(lines.filter((line) => /^ *(?:[-*+]|-+|=+) *$/.test(line))).toEqual([]);
      const titles = lines.filter((line) => line.startsWith("- [ ] "));
      expect(titles).toContain("- [ ] **(empty)**");
      for (const title of titles) expect(title).toMatch(BOLD);
    }
  });
});

describe("what a report says of an input it did not read", () => {
  const forms = (report: AuditReport): string[] => [render(report, "html"), markdown(report)];

  test("nothing scanned: no count of coverage gaps", () => {
    for (const text of forms(analyze(null, loadRulePack()))) {
      expect(text).not.toMatch(/Coverage gaps: (0|none)/);
      expect(text).toContain("The database was not scanned");
    }
  });

  test.each([
    ["not-provided", "Code: not scanned"],
    ["incomplete", "Code: incomplete"],
    ["scanned", "Code: no source file was found"],
  ] as const)("code that is %s with no source file read", (status, expected) => {
    const report = primaryReport();
    report.inputs.code = status;
    report.code = null;
    for (const text of forms(report)) {
      expect(text).toContain(expected);
      expect(text.includes("no source file was found")).toBe(status === "scanned");
    }
  });

  test.each([
    ["scanned", "No installed shim was recognised."],
    ["incomplete", "The database was not completely scanned, so installed shims are not known."],
    ["not-provided", "The database was not scanned, so installed shims are not known."],
  ] as const)("installed shims of a database that is %s", (status, expected) => {
    const report = primaryReport();
    report.inputs.database = status;
    report.installed_shims = [];
    for (const text of forms(report)) {
      expect(text).toContain(expected);
      expect(text.includes("No installed shim was recognised.")).toBe(status === "scanned");
    }
  });
});

describe("the suppressions table", () => {
  const rows = (report: AuditReport): string[] => {
    const text = markdown(report);
    const section = text.slice(text.indexOf("## Suppressions"), text.indexOf("## Method"));
    return section.split("\n").filter((line) => line.startsWith("| `"));
  };

  test("says counted again only of a finding that is counted", () => {
    const report = structuredClone(joined);
    const counted = report.findings.find((f) => f.location.input === "database");
    const possible = report.findings.find(
      (f) => f.location.input === "code" && f.confidence === "possible",
    );
    const experimental = report.findings.find(
      (f) => f.location.input === "database" && f.rule_id !== counted?.rule_id,
    );
    const rule = report.rules.find(({ id }) => id === experimental?.rule_id);
    if (!counted || !possible || !experimental || !rule) throw new Error("findings missing");
    rule.status = "experimental";
    for (const [finding, reason] of [
      [counted, "zzCounted"],
      [possible, "zzPossible"],
      [experimental, "zzExperimental"],
    ] as const) {
      finding.suppression = { reason, expires: "2026-01-01", expired: true };
    }
    const written = rows(report);
    const row = (reason: string): string => written.find((line) => line.includes(reason)) ?? "";
    expect(row("zzCounted")).toContain("expired, counted again");
    for (const reason of ["zzPossible", "zzExperimental"]) {
      expect(row(reason)).toContain("expired, listed again, not counted");
    }
  });

  test("tells two calls of one shape apart by their place", () => {
    const report = structuredClone(joined);
    const [one, two] = report.findings.filter((f) => f.location.input === "code");
    if (one?.location.input !== "code" || two?.location.input !== "code")
      throw new Error("no code");
    two.subject = one.subject;
    two.rule_id = one.rule_id;
    for (const finding of [one, two]) {
      finding.suppression = { reason: "kept", by: "inline", expires: null, expired: false };
    }
    const written = rows(report);
    expect(written).toHaveLength(2);
    for (const { location } of [one, two]) {
      if (location.input !== "code") continue;
      const place = `\`${location.file}:${location.line}:${location.column}\``;
      expect(written.filter((line) => line.includes(place))).toHaveLength(1);
    }
  });
});

test("the style gives code in a table cell a width of its own", () => {
  // Without it a narrow page wraps such a cell every few characters instead of scrolling.
  const css = readFileSync("data/report/report.css", "utf8");
  expect(css).toMatch(/td code,\s*th code \{[^}]*width: max-content;[^}]*max-width: \d+ch;/);
});
