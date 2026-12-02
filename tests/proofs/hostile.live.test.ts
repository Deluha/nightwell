// Live: needs the started fixture and NIGHTWELL_LIVE=1. The proof that hostile content of the scanned
// database (R10) is neutralised in the live audit: the terminal output holds no character a terminal
// acts on, every hostile name appears there only as a visible escape, and the JSON report parses and
// holds none of those characters raw either.
import { describe, expect, test } from "vitest";
import { analyze, collectSnapshot, loadRulePack, parseReport, render } from "../../src/index.ts";
import { encodeForTerminal } from "../../src/report/encode.ts";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { hasActive } from "../report/active.ts";
import { LIVE } from "./live.ts";

// The only sequence colour may write: ESC, a bracket, digits and semicolons, then `m`.
// eslint-disable-next-line no-control-regex
const SGR = /\u001b\[[0-9;]*m/g;
describe.skipIf(!LIVE)("hostile content of the scanned database", () => {
  test("is neutralised in the terminal output and the JSON report of a live audit", async () => {
    const snapshot = await collectSnapshot({ connectionString: FIXTURE_DATABASE_URL });
    const report = analyze(snapshot, loadRulePack());
    expect(report.inputs.database).toBe("scanned");

    // Every text of the report a hostile project could shape, that holds a character to neutralise.
    const hostile = new Set<string>();
    for (const finding of report.findings) {
      const { subject, evidence } = finding;
      for (const text of [subject.schema, subject.name, subject.signature, subject.parent]) {
        if (text !== null && hasActive(text)) hostile.add(text);
      }
      for (const text of [evidence.matched, ...evidence.path]) {
        if (hasActive(text)) hostile.add(text);
      }
    }
    // The fixture's escape-bearing names, policies and functions reach findings.
    expect(hostile.size).toBeGreaterThan(0);

    for (const options of [
      { verbose: true },
      { verbose: true, color: true },
      { color: true },
      {},
    ]) {
      const text = render(report, "terminal", options);
      const plain = options.color === true ? text.replace(SGR, "") : text;
      expect(
        hasActive(plain, { lineFeedAllowed: true }),
        `raw active character, ${JSON.stringify(options)}`,
      ).toBe(false);
      for (const value of hostile)
        expect(plain.includes(value), JSON.stringify(options)).toBe(false);
    }

    // With every subject listed, a hostile name is shown as its escaped form.
    const verbose = render(report, "terminal", { verbose: true });
    const shown = [...hostile].filter((value) => verbose.includes(encodeForTerminal(value)));
    expect(shown.length).toBeGreaterThan(0);

    const json = render(report, "json");
    // Only the layout's own line feeds are raw; no value of the report holds a character to neutralise.
    expect(hasActive(json, { lineFeedAllowed: true }), "raw active character in the JSON").toBe(
      false,
    );
    expect(parseReport(json)).toBeDefined();
    expect(JSON.parse(json)).toMatchObject({ inputs: { database: "scanned" } });
    for (const value of hostile) expect(json.includes(value)).toBe(false);
  }, 120_000);
});
