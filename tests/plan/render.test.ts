import { describe, expect, test } from "vitest";
import { computePlan, factTriggersOf } from "../../src/plan/compute.ts";
import { shippedPlanDefinition } from "../../src/plan/load.ts";
import { renderPlanMarkdown } from "../../src/report/plan-markdown.ts";
import { renderPlanTerminal } from "../../src/report/plan-terminal.ts";
import { primaryReport } from "../report/primary.ts";

const report = primaryReport();
const plan = computePlan(
  shippedPlanDefinition(),
  { ...report, facts: factTriggersOf(report.plan) },
  { shims: true },
);

describe("the printed plan", () => {
  test.each([renderPlanTerminal, renderPlanMarkdown])(
    "says how many experimental ties it leaves out, only when there are any (%o)",
    (render) => {
      expect(render(report, plan)).not.toContain("experimental rules");
      const rule = report.findings.find((finding) => finding.severity !== "portable")?.rule_id;
      const rules = report.rules.map((entry) =>
        entry.id === rule ? { ...entry, status: "experimental" as const } : entry,
      );
      const apart = { ...report, rules };
      const computed = computePlan(
        shippedPlanDefinition(),
        { ...apart, facts: factTriggersOf(report.plan) },
        { shims: true },
      );
      expect(computed.experimental).toBeGreaterThan(0);
      const line = /Ties of experimental rules, not planned: (.*)/.exec(render(apart, computed));
      const printed = [...(line?.[1] ?? "").matchAll(/\d+/g)].map(Number);
      expect(printed.reduce((sum, count) => sum + count, 0)).toBe(computed.experimental);
    },
  );

  test("shows an encoded control character apart from a hand-written escape in Markdown", () => {
    const title = "\u001b \\x1b \\*";
    const steps = plan.steps.map((step, at) => (at === 0 ? { ...step, title } : step));
    expect(renderPlanMarkdown(report, { ...plan, steps })).toContain(
      String.raw`- [ ] **\\x1b \\\\x1b \\\\\***`,
    );
  });

  test("keeps the lines of what a step comes after within 80 columns", () => {
    const lines = renderPlanTerminal(report, plan, { width: 80 }).split("\n");
    const after: string[] = [];
    lines.forEach((line, at) => {
      if (!line.startsWith("    After:")) return;
      after.push(line);
      for (let next = at + 1; lines[next]?.startsWith("      ") === true; next += 1) {
        after.push(lines[next] ?? "");
      }
    });
    expect(after.join(" ")).toContain("need not be kept");
    expect(after.filter((line) => line.length > 80)).toEqual([]);
  });
});
