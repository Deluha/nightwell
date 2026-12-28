import { describe, expect, test } from "vitest";
import { parseReport, render, type AuditReport } from "../../src/index.ts";
import { computeScore, sharesOf } from "../../src/score/compute.ts";
import { loadScoreDefinition } from "../../src/score/load.ts";
import { primaryReport } from "../report/primary.ts";

const TITLE = "Dependency score by area";

describe("the score in a report", () => {
  test("a report written before the score validates and renders without the section", () => {
    const older: AuditReport = primaryReport();
    delete older.score;
    const parsed = parseReport(render(older, "json"));
    expect(parsed.score).toBeUndefined();
    const text = render(parsed, "terminal");
    expect(text).toContain("Ties by area");
    expect(text).not.toContain(TITLE);
  });

  test("the section fits width 80 and states that it is no estimate", () => {
    const text = render(primaryReport(), "terminal", { width: 80 });
    const section = text.slice(text.indexOf(TITLE)).split("\n\n")[0] ?? "";
    expect(section.replaceAll("\n", " ")).toContain("The score is not an effort or time estimate.");
    for (const line of section.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });

  test("an area that was not scanned shows no number", () => {
    const report = primaryReport();
    report.score = {
      definition_version: 1,
      areas: [
        {
          area: "auth",
          status: "not-scanned",
          gaps: [{ input: "database", status: "not-provided" }],
          band: null,
          ties: null,
          share: null,
        },
      ],
    };
    const text = render(report, "terminal");
    expect(text).toContain("auth: not scanned\n  gaps: database not provided\nEach confidence");
  });

  test("the heading of possible matches agrees with the score that counts them", () => {
    const report = primaryReport();
    const held = report.findings.find(({ area }) => area === "database");
    if (held === undefined) throw new Error("no database finding");
    report.findings.push({
      ...held,
      confidence: "possible",
      location: { input: "code", file: "a.ts", line: 1, column: 1, symbol: null },
    });
    report.score = computeScore(loadScoreDefinition(), report, sharesOf(report.score));
    const counted = report.score.areas.find(({ area }) => area === "database")?.ties?.[2];
    expect(Object.values(counted?.severities ?? {}).some((count) => count > 0)).toBe(true);
    const heading = (given: AuditReport): string =>
      render(given, "terminal", { width: 80 })
        .split("\n")
        .find((line) => line.startsWith("Possible matches")) ?? "";
    expect(heading(report)).toContain("(counted only as possible in the score)");
    expect(heading(report).length).toBeLessThanOrEqual(80);
    delete report.score;
    expect(heading(report)).toContain("(not counted above)");
  });
});
