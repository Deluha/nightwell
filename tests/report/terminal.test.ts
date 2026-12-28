import { describe, expect, test } from "vitest";
import { loadCodeReport } from "../../scripts/lib/variants.ts";
import { analyze, loadRulePack, render, type AuditReport } from "../../src/index.ts";
import { subjectDisplay } from "../../src/model/finding.ts";
import { expectGolden } from "./golden.ts";
import { primaryReport } from "./primary.ts";

const GOLDEN = "tests/golden/terminal-primary";
// ESC, then a bracket and parameters, then `m`: the only sequence colour may produce.
// eslint-disable-next-line no-control-regex
const SGR = /\u001b\[[0-9;]*m/g;
// Every character a terminal acts on, apart from the line feed that ends a line.
const ACTIVE = new RegExp(
  // eslint-disable-next-line no-control-regex
  "[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]",
);

describe("the terminal summary of the primary snapshot's report", () => {
  test("matches its golden file", () => {
    expectGolden(`${GOLDEN}.txt`, render(primaryReport(), "terminal", { width: 100 }));
  });

  test("matches its golden file with every subject listed", () => {
    expectGolden(
      `${GOLDEN}-verbose.txt`,
      render(primaryReport(), "terminal", { width: 100, verbose: true }),
    );
  });

  test("of a report made without a database matches its golden file", () => {
    const report = analyze(null, loadRulePack());
    expectGolden("tests/golden/terminal-no-database.txt", render(report, "terminal"));
  });

  test(
    "joined with code, or of code alone, matches its golden files",
    { timeout: 60_000 },
    async () => {
      const pack = loadRulePack();
      const both = { ...(await loadCodeReport(pack)).report, label: "local" };
      expectGolden(`${GOLDEN}-code.txt`, render(both, "terminal", { width: 100 }));
      expectGolden(
        `${GOLDEN}-code-verbose.txt`,
        render(both, "terminal", { width: 100, verbose: true }),
      );
      const alone = (await loadCodeReport(pack, false)).report;
      expectGolden(
        "tests/golden/terminal-code-only.txt",
        render(alone, "terminal", { width: 100 }),
      );
    },
  );

  test("is the same text for the same report and options, and the defaults are width 100, no colour", () => {
    const report = primaryReport();
    const text = render(report, "terminal");
    expect(render(primaryReport(), "terminal")).toBe(text);
    expect(render(report, "terminal", { width: 100, color: false, verbose: false })).toBe(text);
    expect(text.endsWith("\n")).toBe(true);
  });

  test("holds each section, the two statements and the pack version", () => {
    const text = render(primaryReport(), "terminal");
    for (const part of [
      "Nightwell audit · pack ",
      " · label: local",
      "Inputs    database: scanned   code: not provided   project config: not provided",
      "Ties by area",
      "  total",
      "Findings\n",
      "Coverage gaps: none",
      "Not assessed: ",
      "Rule pack: ",
      "A tie is a dependency, not a defect.",
      "Nightwell is not a security or performance linter.",
      "Next: nightwell audit --format json --out report.json",
      "nightwell render report.json",
    ]) {
      expect(text).toContain(part);
    }
  });

  test("keeps every line within the width, whatever it is", () => {
    for (const width of [100, 90, 80]) {
      for (const verbose of [false, true]) {
        const lines = render(primaryReport(), "terminal", { width, verbose }).split("\n");
        // The counts table is fixed; the other lines wrap or are cut.
        const wide = lines.filter(
          (line) => line.length > width && !line.includes("|") && !line.startsWith("Severity"),
        );
        expect(wide, `width ${width}`).toEqual([]);
      }
    }
  });

  test("counts ties by severity and by tie kind in separate blocks, with portable apart", () => {
    const report = primaryReport();
    const text = render(report, "terminal");
    const total = text.split("\n").find((line) => line.startsWith("  total")) ?? "";
    const [severities = "", kinds = "", portable = ""] = total
      .split("|")
      .map((part) => part.trim());
    const numbers = (part: string): number[] =>
      part.replace("total", "").trim().split(/\s+/).map(Number);
    const ties = report.findings.filter((finding) => finding.severity !== "portable");
    expect(numbers(severities).reduce((a, b) => a + b, 0)).toBe(ties.length);
    expect(numbers(kinds)).toHaveLength(3);
    expect(numbers(portable)).toEqual([
      report.findings.filter((finding) => finding.severity === "portable").length,
    ]);
  });

  test("names severity in words, with or without colour", () => {
    const report = primaryReport();
    const plain = render(report, "terminal");
    const coloured = render(report, "terminal", { color: true });
    expect(plain).toContain("severity: needs-redesign");
    expect(coloured.replace(SGR, "")).toBe(plain);
    expect(coloured).not.toBe(plain);
  });

  test("shows an experimental rule apart and does not count it", () => {
    const report = primaryReport();
    const id = report.rules[0]?.id ?? "";
    const experimental: AuditReport = {
      ...report,
      rules: report.rules.map((rule) =>
        rule.id === id ? { ...rule, status: "experimental" } : rule,
      ),
    };
    const text = render(experimental, "terminal");
    const [counted = "", apart = ""] = text.split("Experimental rules (shown apart");
    expect(counted).not.toContain(`(${id})`);
    expect(apart).toContain(`(${id})`);
    expect(render(report, "terminal")).not.toContain("Experimental rules");
  });

  test("lists a gap with its status and says none when there is none", () => {
    const report = primaryReport();
    const gap: AuditReport = {
      ...report,
      inputs: { ...report.inputs, database: "incomplete" },
      coverage: [
        ...report.coverage,
        { query: "q.one", status: "no-privilege", rows: 0, detail: "read refused" },
      ],
    };
    expect(render(gap, "terminal")).toContain(
      "Coverage gaps\n  q.one  no-privilege  rows 0  read refused",
    );
    expect(render(gap, "terminal")).toContain("database: incomplete");
  });
});

describe("hostile content", () => {
  const hostile =
    "a\u001b[2J\u001b]0;x\u0007b\rc\u202ed\u200de::error::x<script>alert(1)</script>\u0085\u2028";

  function hostileReport(): AuditReport {
    const report = primaryReport();
    const first = report.findings[0];
    if (first === undefined) throw new Error("the sample has no finding");
    return {
      ...report,
      label: hostile,
      platform: {
        deployment: "hosted",
        basis: [],
        inventory: "matched",
        hosted_reference: "2026\u001b[31m",
      },
      pack: { ...report.pack, version: hostile },
      not_assessed: [hostile],
      coverage: [{ query: hostile, status: "partial", rows: 1, detail: hostile }],
      rules: report.rules.map((rule) =>
        rule.id === first.rule_id ? { ...rule, title: hostile } : rule,
      ),
      findings: report.findings.map((finding) =>
        finding.rule_id === first.rule_id
          ? {
              ...finding,
              subject: { ...finding.subject, schema: hostile, name: hostile },
              evidence: { ...finding.evidence, path: [hostile], matched: hostile },
            }
          : finding,
      ),
    };
  }

  test.each([false, true])(
    "leaves no raw control or bidirectional character (verbose %s)",
    (verbose) => {
      const text = render(hostileReport(), "terminal", { verbose });
      expect(text).not.toMatch(ACTIVE);
      expect(text).not.toMatch(/^::/m);
      expect(text).not.toContain("\u001b");
      expect(text).toContain("2026\\x1b[31m");
      expect(text).toContain("\\x1b[2J");
      expect(text).toContain("\\x07");
      expect(text).toContain("\\x0d");
      expect(text).toContain("\\u202e");
      expect(text).toContain("\\u200d");
      expect(text).toContain("\\x85");
      expect(text).toContain("\\u2028");
      expect(text).toContain("::error::x<script>alert(1)</script>");
    },
  );

  test("a backslash in a value cannot forge an escape", () => {
    const report = { ...primaryReport(), label: "\\x1b" };
    expect(render(report, "terminal")).toContain("label: \\\\x1b");
  });

  test("with colour on, only SGR sequences appear", () => {
    for (const verbose of [false, true]) {
      const text = render(hostileReport(), "terminal", { color: true, verbose });
      const stripped = text.replace(SGR, "");
      expect(stripped).not.toContain("\u001b");
      expect(stripped).not.toMatch(ACTIVE);
      expect(text.match(SGR)?.length ?? 0).toBeGreaterThan(0);
    }
  });

  test("warns of each true posture flag in plain words, and of none when all are false", () => {
    const flags = ["superuser", "bypass_rls", "owns_user_tables", "can_write"] as const;
    const words = [
      "is a superuser",
      "bypasses row security",
      "owns user tables",
      "can write to user tables",
    ];
    const quiet: AuditReport = primaryReport();
    quiet.connecting_role = {
      superuser: false,
      bypass_rls: false,
      owns_user_tables: false,
      can_write: false,
    };
    expect(render(quiet, "terminal")).not.toContain("least-privilege");
    flags.forEach((flag, index) => {
      const report: AuditReport = primaryReport();
      report.connecting_role = {
        superuser: false,
        bypass_rls: false,
        owns_user_tables: false,
        can_write: false,
        [flag]: true,
      };
      expect(render(report, "terminal")).toContain(
        `The connecting role ${words[index]}; a least-privilege role is in sql/scanner-role.sql.`,
      );
    });
  });

  describe("the platform lines", () => {
    const withPlatform = (platform: AuditReport["platform"]): string => {
      const report: AuditReport = primaryReport();
      report.platform = platform;
      return render(report, "terminal", { width: 100 });
    };
    const hosted = ["signature-schemas", "signature-roles", "platform-host"] as const;

    test("states the deployment, the inventory state and the basis, and no note when matched", () => {
      const text = withPlatform({
        deployment: "hosted",
        basis: [...hosted],
        inventory: "matched",
        hosted_reference: "none",
      });
      expect(text).toContain("Platform  deployment: hosted   inventory: matched");
      expect(text).toContain("basis: signature schemas, signature roles, platform host");
      expect(text).not.toContain("capped at probable");
      expect(text).not.toContain("were skipped");
    });

    test("says that findings decided by a differing inventory are capped at probable", () => {
      const text = withPlatform({
        deployment: "self-hosted-or-local",
        basis: ["signature-schemas", "signature-roles", "auth-migration-unread"],
        inventory: "differs",
        hosted_reference: "none",
      });
      expect(text).toContain("inventory: differs");
      expect(text).toContain("auth migration unread");
      expect(text.replaceAll(/\s+/g, " ")).toContain(
        "findings on managed-schema objects and database-level grants that the inventory does not list are capped at probable.",
      );
    });

    test("says that managed-schema objects were skipped when no inventory applies", () => {
      const text = withPlatform({
        deployment: "hosted",
        basis: [...hosted],
        inventory: "none",
        hosted_reference: "none",
      });
      expect(text.replaceAll(/\s+/g, " ")).toContain(
        "No platform inventory applies to this database: objects in the managed schemas were skipped.",
      );
    });

    test.each(["not-supabase", "unknown"] as const)(
      "adds no inventory note for %s",
      (deployment) => {
        const text = withPlatform({
          deployment,
          basis: ["signature-schemas", "signature-roles"],
          inventory: "none",
          hosted_reference: "none",
        });
        expect(text).toContain(`deployment: ${deployment.replaceAll("-", " ")}`);
        expect(text).not.toContain("were skipped");
      },
    );

    test("states the hosted reference once, factually", () => {
      const none = withPlatform({
        deployment: "hosted",
        basis: [...hosted],
        inventory: "matched",
        hosted_reference: "none",
      });
      expect(none.split("hosted reference").length).toBe(2);
      expect(none).toContain("hosted reference: none (rules proven on local boots only)");
      const dated = withPlatform({
        deployment: "hosted",
        basis: [...hosted],
        inventory: "matched",
        hosted_reference: "2026-12-10",
      });
      expect(dated).toContain("hosted reference: 2026-12-10");
    });

    test("encodes what a hostile report puts there", () => {
      const text = withPlatform({
        deployment: "hosted\u001b[31m" as never,
        basis: ["platform-host\u001b[31m" as never],
        inventory: "none",
        hosted_reference: "none",
      });
      expect(ACTIVE.test(text.replaceAll("\n", ""))).toBe(false);
    });
  });
});

describe("findings listed apart", () => {
  const LONG = "a_very_long_subject_name_".repeat(8);
  const OBJECT = {
    kind: "table",
    schema: "public",
    name: "t",
    signature: null,
    parent: null,
  } as const;

  test.each([80, 100])("keeps confidence, path and object apart at width %i", (width) => {
    const base = primaryReport();
    const [first] = base.findings;
    if (first === undefined) throw new Error("no finding");
    const report: AuditReport = {
      ...base,
      findings: ["certain", "probable", "possible"].map((confidence, index) => ({
        ...first,
        confidence: confidence as AuditReport["findings"][number]["confidence"],
        subject: { ...first.subject, name: `${LONG}${index}` },
        evidence: { ...first.evidence, path: [`${LONG}step`, "end"] },
        reaches: OBJECT,
      })),
    };
    const lines = render(report, "terminal", { width, verbose: true }).split("\n");
    for (const [index, confidence] of ["certain", "probable", "possible"].entries()) {
      const at = lines.findIndex(
        (line) =>
          line.startsWith("      ") &&
          line.includes("…") &&
          line.includes(`${index}  ${confidence}`),
      );
      expect(at).toBeGreaterThan(-1);
      expect(lines[at + 1]).toBe("        reaches table public.t");
      expect(lines[at]?.length).toBeLessThanOrEqual(width);
    }
  });

  test("cuts a long path, leaving the subject whole and the object on its own line", () => {
    const base = primaryReport();
    const [first] = base.findings;
    if (first === undefined) throw new Error("no finding");
    const report: AuditReport = {
      ...base,
      findings: [
        {
          ...first,
          confidence: "certain",
          evidence: { ...first.evidence, path: [LONG] },
          reaches: OBJECT,
        },
      ],
    };
    const lines = render(report, "terminal", { width: 100, verbose: true }).split("\n");
    const at = lines.findIndex((line) => line.includes("  certain  via "));
    expect(lines[at]).toHaveLength(100);
    expect(lines[at]).toContain(`      ${subjectDisplay(first.subject)}  certain  via a_very`);
    expect(lines[at]?.endsWith("…")).toBe(true);
    expect(lines[at + 1]).toBe("        reaches table public.t");
  });

  test.each([80, 100])("keeps the end of a long subject apart at width %i", (width) => {
    const base = primaryReport();
    const [first] = base.findings;
    if (first === undefined) throw new Error("no finding");
    const call = { ...first.subject, kind: "code-call", name: LONG, parent: null } as const;
    const place = { input: "code", file: `${LONG}.ts`, line: 7, symbol: null } as const;
    const grant = `function public.${LONG}() to`;
    const report: AuditReport = {
      ...base,
      findings: [
        { ...first, subject: call, location: { ...place, column: 1 } },
        { ...first, subject: call, location: { ...place, column: 2 } },
        ...["anon (EXECUTE)", "authenticated (EXECUTE)"].map((to) => ({
          ...first,
          subject: { ...call, kind: "function" as const, name: `${grant} ${to}` },
        })),
      ],
    };
    const lines = render(report, "terminal", { width, verbose: true })
      .split("\n")
      .filter((line) => line.startsWith("      ") && line.includes("…"));
    for (const end of [
      ".ts:7:1  ",
      ".ts:7:2  ",
      " to anon (EXECUTE)  ",
      " to authenticated (EXECUTE)  ",
    ]) {
      expect(lines.filter((line) => line.includes(end))).toHaveLength(1);
    }
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(width);
  });

  test(
    "shows the whole place of every code finding of the fixture",
    { timeout: 60_000 },
    async () => {
      const { report } = await loadCodeReport(loadRulePack());
      const text = render(report, "terminal", { width: 100, verbose: true });
      const places = report.findings.flatMap(({ location, confidence, suppression }) =>
        location.input === "code" && suppression === undefined
          ? [` at ${location.file}:${location.line}:${location.column}  ${confidence}`]
          : [],
      );
      expect(places.length).toBeGreaterThan(0);
      for (const place of places) {
        // The start of the place may be cut away with the middle of the subject, never its end.
        const end = place.slice(place.indexOf(":") - 12);
        expect(text).toContain(end);
      }
    },
  );

  test("puts a suppressed finding in a block of its own, whatever its confidence", () => {
    const base = primaryReport();
    const [first] = base.findings;
    if (first === undefined) throw new Error("no finding");
    const report: AuditReport = {
      ...base,
      findings: [
        {
          ...first,
          confidence: "possible",
          location: { input: "code", file: "a.js", line: 1, column: 1, symbol: null },
          suppression: { reason: "r", expires: null, expired: false },
        },
      ],
    };
    const text = render(report, "terminal");
    expect(text).toContain(
      "Findings\n  none\n\nSuppressed (not listed or counted above)\n  1 finding suppressed by the configuration file\n",
    );
  });
});

describe("the shim of a finding and the split by resolution", () => {
  const without = (): AuditReport => {
    const report = primaryReport();
    for (const finding of report.findings) delete finding.shim;
    for (const area of report.score?.areas ?? []) {
      for (const entry of area.ties ?? []) delete entry.resolutions;
    }
    return report;
  };

  test("are shown when the report holds them, and absent from a report without them", () => {
    const text = render(primaryReport(), "terminal", { width: 100 });
    expect(text).toContain("shim: auth-users");
    expect(text).toContain("by shim");
    expect(text).toContain("per item");
    const older = render(without(), "terminal", { width: 100 });
    expect(older).not.toMatch(/shim|per item/);
  });

  test("stay within a narrow width", () => {
    const text = render(primaryReport(), "terminal", { width: 80 });
    const added = text.split("\n").filter((line) => /by shim|per item/.test(line));
    expect(added.length).toBeGreaterThan(0);
    for (const line of added) expect(line.length).toBeLessThanOrEqual(80);
  });
});
