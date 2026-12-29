import { describe, expect, test } from "vitest";
import type { AuditReport, InstalledShim, InstalledShimState } from "../../src/index.ts";
import { compareText } from "../../src/model/canonical.ts";
import { FEATURE_AREAS } from "../../src/model/areas.ts";
import type { Plan } from "../../src/model/plan.ts";
import { computePlan, factTriggersOf } from "../../src/plan/compute.ts";
import { shippedPlanDefinition } from "../../src/plan/load.ts";
import { encodeForTerminal } from "../../src/report/encode.ts";
import { renderPlanMarkdown } from "../../src/report/plan-markdown.ts";
import { renderPlanTerminal } from "../../src/report/plan-terminal.ts";
import { expectGolden } from "./golden.ts";
import { primaryReport } from "./primary.ts";

const ACTIVE = new RegExp(
  // eslint-disable-next-line no-control-regex
  "[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]",
);
// eslint-disable-next-line no-control-regex
const SGR = /\u001b\[[0-9;]*m/g;

function held<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}

const planOf = (report: AuditReport, shims: boolean): Plan =>
  computePlan(
    shippedPlanDefinition(),
    { ...report, facts: factTriggersOf(report.plan) },
    { shims },
  );

const FORMS = {
  terminal: (report: AuditReport, plan: Plan) => renderPlanTerminal(report, plan),
  markdown: renderPlanMarkdown,
};

describe("the plan of the primary snapshot's report", () => {
  test.each(["terminal", "markdown"] as const)(
    "matches its golden files, %s, with and without shims",
    (form) => {
      const report = primaryReport();
      // A golden of the checklist is no Markdown file of the repository.
      expectGolden(
        `tests/golden/plan-${form}-primary.txt`,
        FORMS[form](report, planOf(report, true)),
      );
      expectGolden(
        `tests/golden/plan-${form}-primary-no-shims.txt`,
        FORMS[form](report, planOf(report, false)),
      );
    },
  );

  test("without shims names none and relaxes no edge", () => {
    const report = primaryReport();
    for (const render of Object.values(FORMS)) {
      const text = render(report, planOf(report, false));
      expect(text).toContain("No interim shim is assumed.");
      expect(text).not.toContain("Interim shims:");
      expect(text).not.toContain("need not be kept");
    }
  });

  const installedShim = (id: string, state: InstalledShimState): InstalledShim => ({
    id,
    version: 1,
    shipped_version: state === "outdated" ? 2 : 1,
    state,
    dependents: [],
  });
  const flat = (text: string): string => text.replace(/[`\s]+/g, " ");

  test.each([
    ["outdated", "outdated"],
    ["in-use", "in use"],
    ["removable", "removable"],
  ] as const)(
    "says of a proposed shim already on the scanned database that it is %s",
    (state, words) => {
      const report = primaryReport();
      const plan = planOf(report, true);
      const id = held(plan.steps.flatMap((step) => step.shims)[0]);
      const carrying = { ...report, installed_shims: [installedShim(id, state)] };
      for (const render of Object.values(FORMS)) {
        expect(flat(render(carrying, plan))).toContain(
          `${id} (already on the scanned database: ${words})`,
        );
      }
    },
  );

  test("does not call the scanned database the source where it is not on the platform", () => {
    const report = primaryReport();
    const plan = planOf(report, true);
    const id = held(plan.steps.flatMap((step) => step.shims)[0]);
    const destination = {
      ...report,
      platform: { ...held(report.platform ?? undefined), deployment: "not-supabase" as const },
      installed_shims: [installedShim(id, "in-use")],
    };
    for (const render of Object.values(FORMS)) {
      const note = /\(already on [^)]*\)/.exec(flat(render(destination, plan)))?.[0];
      expect(note).toBe("(already on the scanned database: in use)");
    }
  });

  const variant = (): InstalledShim => ({
    ...installedShim("roles-no-bypass", "in-use"),
    variant_of: "roles",
  });

  test.each([
    [
      "the variant",
      [variant()],
      "its variant roles-no-bypass is already on the scanned database: in use",
    ],
    [
      "the original and its variant",
      [installedShim("roles", "removable"), variant()],
      "already on the scanned database: removable; its variant roles-no-bypass is already on the scanned database: in use",
    ],
  ])("notes on a step's shim that %s is installed", (_, installed, note) => {
    const report = primaryReport();
    const plan = planOf(report, true);
    for (const render of Object.values(FORMS)) {
      const text = flat(render({ ...report, installed_shims: installed }, plan));
      expect(text).toContain(`roles (${note})`);
    }
  });

  test("says nothing of a shim where none is installed or no step names the installed one", () => {
    const report = primaryReport();
    const plan = planOf(report, true);
    const unnamed = { ...report, installed_shims: [installedShim("not-proposed", "in-use")] };
    for (const render of Object.values(FORMS)) {
      expect(flat(render(report, plan))).not.toContain("already on");
      expect(render(unnamed, plan)).toBe(render(report, plan));
    }
  });

  test("lists every finding in both forms with --verbose, grouped under its rule", () => {
    const report = primaryReport();
    const plan = planOf(report, true);
    const listed = plan.steps.reduce((sum, step) => sum + step.findings.length, 0);
    const markdown = renderPlanMarkdown(report, plan, { verbose: true });
    const lines = markdown.split("\n");
    expect(lines.filter((line) => /^ {6}- `/.test(line))).toHaveLength(listed);
    expect(markdown).not.toContain("more not listed");
    const counts = lines.flatMap(
      (line) => /^ {4}- `[^`]*` \([a-z-]+ (\d+)\)$/.exec(line)?.[1] ?? [],
    );
    expect(counts.reduce((sum, count) => sum + Number(count), 0)).toBe(listed);
    expect(lines.filter((line) => line.startsWith("- [ ] "))).toHaveLength(plan.steps.length);
    expect(renderPlanTerminal(report, plan, { verbose: true })).not.toContain("--verbose");
  });

  test("states each input, and what a missing one leaves out", () => {
    const report = primaryReport();
    report.inputs = { database: "not-provided", code: "incomplete", "project-config": "scanned" };
    report.coverage = [{ query: "q", status: "partial", rows: 1, detail: null }];
    for (const render of Object.values(FORMS)) {
      const text = render(report, planOf(report, true)).replaceAll(/\s+/g, " ");
      expect(text).toContain("database: not scanned");
      expect(text).toContain("code: incomplete");
      expect(text).toContain(
        "The database was not scanned, so steps triggered by database findings are missing from the plan, not absent from the project.",
      );
      expect(text).not.toContain("The code was not scanned");
      expect(text).toContain("Coverage gaps");
      expect(text).toContain("Nightwell recommends no destination.");
      expect(text).toContain("Steps in one layer have no order between them.");
    }
  });

  test("says when it cannot be told whether a step applies, and marks a possible match", () => {
    const report = primaryReport();
    const plan = planOf(report, true);
    const policies = held(plan.steps.find((step) => step.id === "policies-load"));
    policies.because = { facts: "unknown" };
    const roles = held(plan.steps.find((step) => step.id === "api-roles"));
    const first = held(report.findings.find((finding) => finding.id === roles.findings[0]));
    first.confidence = "possible";
    for (const render of Object.values(FORMS)) {
      const text = render(report, plan);
      expect(text).toContain("Whether this step applies is unknown");
      expect(text).toContain("(possible)");
    }
  });
});

/** One step holding `count` findings of one rule, their names in no order. */
function listing(count: number): { report: AuditReport; plan: Plan; names: string[] } {
  const base = primaryReport();
  const whole = planOf(base, true);
  const step = held(whole.steps.find((found) => found.id === "api-roles"));
  const finding = held(base.findings.find((found) => found.id === step.findings[0]));
  const names = Array.from({ length: count }, (_, n) => `n${String(n).padStart(2, "0")}`);
  // 11 shares no factor with the counts used, so this visits every name once, out of order.
  const findings = names.map((_, n) => ({
    ...finding,
    id: `f${n}`,
    subject: { ...finding.subject, name: held(names[(n * 11) % count]) },
  }));
  const only = { ...step, findings: findings.map(({ id }) => id), after: [], shims: [] };
  return { report: { ...base, findings }, plan: { ...whole, steps: [only] }, names };
}

const named = (text: string): string[] => text.match(/\bn\d\d\b/g) ?? [];

describe("the findings of a step", () => {
  test.each([
    ["terminal", 3],
    ["markdown", 20],
  ] as const)("are all listed up to the limit of the %s form, %i", (form, limit) => {
    const { report, plan, names } = listing(limit);
    const text = FORMS[form](report, plan);
    expect(named(text)).toEqual(names);
    expect(text).toContain(`(open-source-service ${limit})`);
    expect(text).not.toContain("more not listed");
    expect(text).not.toContain("--verbose");
  });

  test("past the limit, the terminal cuts and says once how to list all", () => {
    const { report, plan, names } = listing(4);
    const text = renderPlanTerminal(report, plan);
    expect(named(text)).toEqual(names.slice(0, 3));
    expect(text).toContain("(open-source-service 4)");
    expect(text).toContain("and 1 more not listed");
    expect(text.match(/--verbose lists every finding\./g)).toHaveLength(1);
  });

  test("past the limit, Markdown cuts with an item of its own", () => {
    const { report, plan, names } = listing(21);
    const lines = renderPlanMarkdown(report, plan).split("\n");
    expect(named(lines.join("\n"))).toEqual(names.slice(0, 20));
    expect(
      lines.filter((line) => /^ {4}- `.*` \(open-source-service 21\)$/.test(line)),
    ).toHaveLength(1);
    expect(lines).toContain("      - and 1 more not listed; --verbose lists all");
  });

  test.each(["terminal", "markdown"] as const)("are complete with --verbose, %s", (form) => {
    const { report, plan, names } = listing(23);
    const render = form === "terminal" ? renderPlanTerminal : renderPlanMarkdown;
    const text = render(report, plan, { verbose: true });
    expect(named(text)).toEqual(names);
    expect(text).toContain("(open-source-service 23)");
    expect(text).not.toContain("more not listed");
  });

  test("are grouped by rule, the groups by area and rule id, the title said once", () => {
    const report = primaryReport();
    const plan = planOf(report, true);
    const byId = new Map(report.findings.map((finding) => [finding.id, finding]));
    const titles = new Map(report.rules.map((rule) => [rule.id, rule.title]));
    const expected = new Map(
      plan.steps.map((step) => {
        const found = step.findings.map((id) => held(byId.get(id)));
        const keys = [
          ...new Set(found.map((f) => `${FEATURE_AREAS.indexOf(f.area)}\n${f.rule_id}`)),
        ];
        const groups = keys.sort().map((key) => {
          const rule = held(key.split("\n")[1]);
          const own = found.filter((f) => f.rule_id === rule);
          return `${held(titles.get(rule))} (${held(own[0]).tie_kind} ${own.length})`;
        });
        return [step.id, groups];
      }),
    );
    const groups = renderPlanMarkdown(report, plan)
      .split("\n")
      .flatMap((line) => {
        const match = /^ {4}- `([^`]*)` (\([a-z-]+ \d+\))$/.exec(line);
        return match === null ? [] : [`${match[1]} ${match[2]}`];
      });
    // Step by step, in the order the plan's layers print them.
    const layered = [...plan.steps].sort((a, b) => a.layer - b.layer);
    const inOrder = layered.flatMap((step) => expected.get(step.id) ?? []);
    expect(groups).toEqual(inOrder);
  });

  test("come in code-unit order of the subject within each rule", () => {
    const { report, plan } = listing(5);
    report.findings.forEach((finding, n) => {
      finding.subject.name = held(["b", "a10", "A", "a2", "_"][n]);
    });
    const subjects = renderPlanMarkdown(report, plan)
      .split("\n")
      .flatMap((line) => /^ {6}- `(.*)`$/.exec(line)?.[1] ?? []);
    expect(subjects).toHaveLength(5);
    expect(subjects).toEqual([...subjects].sort(compareText));
  });
});

const flat = (text: string): string => text.replaceAll(/\s+/g, " ");

describe("what both forms of the plan state", () => {
  test("cuts long subjects in the middle, keeping their ends and the possible mark", () => {
    const { report, plan } = listing(2);
    const long = "x".repeat(200);
    report.findings.forEach((finding, n) => {
      finding.subject.name = `${long}_end${n}`;
      finding.confidence = n === 0 ? "possible" : "certain";
    });
    const lines = renderPlanTerminal(report, plan).split("\n");
    const cut = lines.filter((line) => line.includes("xxx"));
    const text = cut.join(" ");
    expect(text).toContain("_end0");
    expect(text).toContain("_end1");
    expect(text.match(/\(possible\)/g)).toHaveLength(1);
    expect(text).toContain("…");
    expect(cut.every((line) => line.length <= 100)).toBe(true);
  });

  test.each(["terminal", "markdown"] as const)("is the audit's two statements, %s", (form) => {
    const text = flat(FORMS[form](primaryReport(), planOf(primaryReport(), true)));
    expect(text).toContain("A tie is a dependency, not a defect.");
    expect(text).toContain("Nightwell is not a security or performance linter.");
  });

  test.each(["terminal", "markdown"] as const)("is the tie kind of every count, %s", (form) => {
    const report = primaryReport();
    const plan = planOf(report, true);
    const ties = report.findings.filter((finding) => finding.severity !== "portable");
    const one = held(ties.find((finding) => finding.tie_kind === "postgres-extension"));
    const two = ties.filter((finding) => finding.tie_kind === "open-source-service").slice(0, 2);
    const chosen = [one, ...two];
    plan.unplanned = chosen.map((finding) => finding.id);
    for (const finding of chosen) {
      finding.suppression = { source: "config", reason: "r", expired: false } as never;
    }
    plan.suppressed = chosen.length;
    const text = flat(FORMS[form](report, plan).replaceAll("`", ""));
    const split = "postgres-extension 1, open-source-service 2";
    expect(text).toContain(`Unplanned findings (no step lists them): ${split}`);
    expect(text).toContain(`Suppressed findings left out: ${split}`);
    // A rule's count names its kind.
    expect(text).not.toMatch(/ \(\d+\)/);
    expect(text).toMatch(/\((postgres-extension|open-source-service|hosted-platform) \d+\)/);
  });

  test.each(["terminal", "markdown"] as const)("is how many portable are left out, %s", (form) => {
    const report = primaryReport();
    const portable = report.findings.filter((finding) => finding.severity === "portable");
    expect(portable.length).toBeGreaterThan(0);
    const plan = planOf(report, true);
    expect(FORMS[form](report, plan)).toContain(
      `Portable findings left out (not ties): ${portable.length}`,
    );
    const without = { ...report, findings: report.findings.filter((f) => !portable.includes(f)) };
    expect(FORMS[form](without, plan)).not.toContain("Portable findings");
  });

  test.each(["terminal", "markdown"] as const)(
    "is that unread project configuration leaves steps out, %s",
    (form) => {
      const report = primaryReport();
      const sentence = "The project configuration was not read";
      report.inputs = { ...report.inputs, "project-config": "not-provided" };
      expect(flat(FORMS[form](report, planOf(report, true)))).toContain(sentence);
      report.inputs = { ...report.inputs, "project-config": "scanned" };
      expect(flat(FORMS[form](report, planOf(report, true)))).not.toContain(sentence);
    },
  );
});

/** The line without its code spans: what a Markdown reader could act on. */
function outsideCode(line: string): { rest: string; spans: string[] } {
  const runs = [...line.matchAll(/(?<!\\)`+/g)];
  const spans: string[] = [];
  let rest = "";
  let from = 0;
  for (let i = 0; i < runs.length; i += 1) {
    const open = held(runs[i]);
    const at = runs.findIndex((run, j) => j > i && run[0].length === open[0].length);
    if (at < 0) continue;
    const close = held(runs[at]);
    rest += line.slice(from, open.index);
    spans.push(line.slice(open.index + open[0].length, close.index));
    from = close.index + close[0].length;
    i = at;
  }
  return { rest: rest + line.slice(from), spans };
}

describe("a hostile report", () => {
  const hostile =
    "a\u001b[2J\u001b]0;x\u0007b\rc\u202ed\u200de::error::x<script>alert(1)</script>\u0085\u2028";
  const active = "``a` [x](http://evil.test) ![i](https://evil.test/p) @octocat <img src=x> `";

  function hostileReport(value: string): { report: AuditReport; plan: Plan } {
    const base = primaryReport();
    const plan = planOf(base, true);
    const report: AuditReport = {
      ...base,
      label: value,
      tls: "unverified",
      pack: { ...base.pack, version: value },
      coverage: [{ query: value, status: "partial", rows: 1, detail: value }],
      rules: base.rules.map((rule) => ({ ...rule, title: value })),
      findings: base.findings.map((finding) => ({
        ...finding,
        subject: { ...finding.subject, schema: value, name: value, parent: value },
      })),
    };
    return { report, plan };
  }

  test.each([false, true])("leaves nothing a terminal acts on (verbose %s)", (verbose) => {
    const { report, plan } = hostileReport(hostile);
    for (const color of [false, true]) {
      const text = renderPlanTerminal(report, plan, { verbose, color }).replace(SGR, "");
      expect(text).not.toMatch(ACTIVE);
      expect(text).not.toMatch(/^::/m);
      for (const escape of [
        "\\x1b[2J",
        "\\x07",
        "\\x0d",
        "\\u202e",
        "\\u200d",
        "\\x85",
        "\\u2028",
      ]) {
        expect(text).toContain(escape);
      }
    }
  });

  test.each([hostile, active, "`", "` x `", "@team", "x\n- [x] done\n# heading"])(
    "stands only in code spans in Markdown: %j",
    (value) => {
      const { report, plan } = hostileReport(value);
      const text = renderPlanMarkdown(report, plan);
      expect(text).not.toMatch(ACTIVE);
      const lines = text.split("\n").map(outsideCode);
      for (const { rest } of lines) {
        expect(rest).not.toMatch(/^::|^# heading|- \[x\]/);
        expect(rest).not.toMatch(/evil|octocat|@team|<script|<img|!\[/);
        // The only links are those of the shipped data.
        for (const [, to] of rest.matchAll(/\]\(([^)]*)\)/g)) expect(to).toMatch(/^<https:\/\//);
      }
      // The value is there, whole, as the content of a span.
      const encoded = encodeForTerminal(value);
      const contents = lines.flatMap(({ spans }) => spans);
      const padded = /^[` ]|[` ]$/.test(encoded) ? ` ${encoded} ` : encoded;
      expect(contents).toContain(padded);
    },
  );

  test("links an https address of the data and no other", () => {
    const report = primaryReport();
    const plan = planOf(report, true);
    const step = held(plan.steps.find((found) => found.id === "auth-service"));
    step.sources = [
      { url: "http://plain.test/a", read: "2026-01-01" },
      { url: "javascript:alert(1)", read: "2026-01-01" },
      { url: "https://ok.test/a b", read: "2026-01-01" },
    ];
    const text = renderPlanMarkdown(report, plan);
    expect(text).toContain("`http://plain.test/a` (read 2026-01-01)");
    expect(text).toContain("`javascript:alert(1)` (read 2026-01-01)");
    expect(text).not.toContain("<https://ok.test");
    expect(text).not.toContain("<http://");
  });
});
