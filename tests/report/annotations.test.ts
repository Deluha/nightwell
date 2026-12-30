// The annotation form: one escaped workflow command for each failing thing, then one plain line.
import { describe, expect, test } from "vitest";
import { validateDocument } from "../../src/model/validate.ts";
import { renderAnnotations } from "../../src/report/annotations.ts";
import { inCode, inDatabase } from "../gate/build.ts";
import { checkDocument, formsReport } from "./forms.ts";
import { expectGolden } from "./golden.ts";

const COMMAND = /^::(warning|notice) (file=[^:,]*,(line=\d+,)?)?title=[^:,]*::.*$/;
const lines = (text: string): string[] => text.split("\n").slice(0, -1);

describe("the annotation form", () => {
  test("has a line for each failing thing, at the level of its severity", () => {
    const text = renderAnnotations(formsReport(), checkDocument());
    expectGolden("tests/golden/annotations-check.txt", text);
    const all = lines(text);
    const commands = all.slice(0, -1);
    // The new tie, the raised one, the changed one, the skipped file and the gate change: the
    // portable and the experimental finding do not fail.
    expect(commands).toHaveLength(5);
    for (const line of commands) expect(line).toMatch(COMMAND);
    expect(commands[0]).toContain("::warning title=");
    expect(commands[1]).toContain("::notice file=web/app.ts,line=3,title=");
    expect(commands[2]).toContain("::notice file=config.toml,title=");
    expect(all.at(-1)).toBe("nightwell check fail, annotations 5.");
  });

  test("lists only the classes that fail", () => {
    const passed = checkDocument({ result: "pass", failing: [] });
    expect(renderAnnotations(formsReport(), passed)).toBe("nightwell check pass, annotations 0.\n");
    const portable = checkDocument({ failing: ["new"], fail_on: "portable" });
    expect(renderAnnotations(formsReport(), portable)).toContain(
      "New portable finding, which is no tie",
    );
    expect(validateDocument("check", passed)).toEqual([]);
  });

  test.each([
    "::error::x",
    "%0A::error::y",
    "a\r\n::stop-commands::t",
    "##[error]z",
    "a,line=9::b",
    "\u001b[31m‮\u0000\ud800",
    "../up",
    "C:\\x",
    "\\\\host\\share",
  ])("keeps a hostile value inside one escaped command: %j", (hostile) => {
    const finding = inCode("code.t.a", hostile);
    const report = formsReport([finding, inDatabase("db.t.a", hostile)]);
    report.rules = report.rules.map((one) => ({ ...one, title: hostile }));
    const check = checkDocument({
      new: report.findings,
      raised: [],
      pack_changed: [],
      gate_changed: [{ change: "rule-off-added", detail: hostile }],
      newly_skipped: [{ path: hostile, reason: "too-large" }],
    });
    const text = renderAnnotations(report, check);
    expect(text).not.toMatch(/[^\P{Cc}\n]|\p{Bidi_Control}/u);
    const all = lines(text);
    expect(all).toHaveLength(5);
    for (const line of all.slice(0, -1)) expect(line).toMatch(COMMAND);
    expect(all.at(-1)).toBe("nightwell check fail, annotations 4.");
    if (/^(\.\.|C:|\\\\)/.test(hostile)) expect(text).not.toContain("file=");
  });

  test.each([
    [50, "nightwell check fail, annotations 50."],
    [51, "nightwell check fail, annotations 50, and 1 more not shown."],
  ])("caps %i annotations", (count, summary) => {
    const many = Array.from({ length: count }, (_, i) => inDatabase("db.t.a", `t${i}`));
    const check = checkDocument({ new: many, failing: ["new"] });
    const all = lines(renderAnnotations(formsReport(many), check));
    expect(all).toHaveLength(Math.min(count, 50) + 1);
    expect(all.at(-1)).toBe(summary);
  });
});

test("a percent sign is escaped, in the file of an annotation and in its text", () => {
  const check = checkDocument({
    new: [inCode("code.t.a", "web/%0A.ts")],
    raised: [],
    pack_changed: [],
    gate_changed: [{ change: "rule-off-added", detail: "a%25" }],
    newly_skipped: [],
  });
  const text = renderAnnotations(formsReport(check.new), check);
  expect(text).toContain("file=web/%250A.ts,");
  expect(text).toContain("a%2525");
});
