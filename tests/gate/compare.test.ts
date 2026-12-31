import { describe, expect, test } from "vitest";
import type { AuditReport, RulePack } from "../../src/index.ts";
import type { Baseline } from "../../src/model/baseline.ts";
import { makeBaseline, ruleDigest } from "../../src/gate/baseline.ts";
import { compare, compareForUpdate } from "../../src/gate/compare.ts";
import { successorsOf } from "../../src/gate/replaced.ts";
import { renderCheckTerminal } from "../../src/report/check-terminal.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import type { Severity } from "../../src/model/enumerations.ts";
import type { Finding } from "../../src/model/finding.ts";
import { parseBaseline } from "../../src/model/parse.ts";
import { validateDocument } from "../../src/model/validate.ts";
import { seededRandom } from "../collect/random.ts";
import { inCode, inConfig, inDatabase, packOf, reportOf, rule, suppressed } from "./build.ts";

const PACK = packOf([
  rule("db.a.one"),
  rule("db.a.two", "needs-redesign"),
  rule("db.a.easy", "portable"),
  { ...rule("db.a.trial"), status: "experimental" },
  rule("code.a.one"),
  rule("config.a.one"),
]);

const baselineOf = (report: AuditReport, pack: RulePack = PACK) =>
  makeBaseline(report, pack, null).baseline;

function run(
  before: Finding[],
  now: Finding[],
  options: {
    pack?: RulePack;
    oldPack?: RulePack;
    before?: Partial<AuditReport>;
    now?: Partial<AuditReport>;
    failOn?: Severity;
  } = {},
) {
  const pack = options.pack ?? PACK;
  const baseline = baselineOf(reportOf(before, options.before), options.oldPack ?? pack);
  const document = compare({
    baseline,
    report: reportOf(now, options.now),
    pack,
    failOn: options.failOn ?? "needs-replacement",
  });
  expect(validateDocument("check", { ...document, stale_suppressions: [] })).toEqual([]);
  return document;
}

const ids = (list: readonly { id: string }[]) => list.map((one) => one.id);
const counts = (document: ReturnType<typeof run>) => ({
  new: document.new.length,
  raised: document.raised.length,
  pack_changed: document.pack_changed.length,
  unchanged: document.unchanged.length,
  suppressed: document.suppressed.length,
  resolved: document.resolved.length,
  not_compared: document.not_compared.length,
});
const NONE = {
  new: 0,
  raised: 0,
  pack_changed: 0,
  unchanged: 0,
  suppressed: 0,
  resolved: 0,
  not_compared: 0,
};

const one = inDatabase("db.a.one", "t");

describe("classes", () => {
  test("a finding the baseline records is unchanged, suppressed there or now", () => {
    for (const [before, now] of [
      [one, one],
      [suppressed(one), suppressed(one)],
      [one, suppressed(one)],
    ] as const) {
      expect(counts(run([before], [now]))).toEqual({ ...NONE, unchanged: 1 });
    }
  });

  test("an absent finding is new and fails; a suppressed one is named apart", () => {
    const failed = run([], [one]);
    expect(counts(failed)).toEqual({ ...NONE, new: 1 });
    expect(failed).toMatchObject({ result: "fail", failing: ["new"] });
    const held = run([], [suppressed(one)]);
    expect(counts(held)).toEqual({ ...NONE, suppressed: 1 });
    expect(held.result).toBe("pass");
    expect(run([], [suppressed(one, undefined, true)]).new).toHaveLength(1);
  });

  test("a suppression that ended makes the finding new", () => {
    for (const before of [suppressed(one), suppressed(one, "inline")]) {
      expect(counts(run([before], [one]))).toEqual({ ...NONE, new: 1 });
      expect(run([before], [suppressed(one, undefined, true)]).new).toHaveLength(1);
    }
  });

  test("a rule that is new or detects otherwise makes an absent finding pack-changed", () => {
    const without = packOf(PACK.rules.filter(({ id }) => id !== "db.a.one"));
    const other = packOf(
      PACK.rules.map((each) =>
        each.id === "db.a.one" ? { ...each, match: { all: [each.match] } } : each,
      ),
    );
    for (const oldPack of [without, other]) {
      const document = run([], [one], { oldPack });
      expect(counts(document)).toEqual({ ...NONE, pack_changed: 1 });
      expect(document.result).toBe("pass");
    }
    const worded = packOf(PACK.rules.map((each) => ({ ...each, message: "other words" })));
    expect(run([], [one], { oldPack: worded }).new).toHaveLength(1);
  });

  test("a different tool version alone changes no class", () => {
    const tool = { name: "nightwell" as const, version: "9.0.0" };
    const document = run([], [one], { now: { tool } });
    expect(document.new).toHaveLength(1);
    expect(document.baseline?.tool_version).not.toBe(document.tool.version);
  });

  test("a gone finding is resolved only when its input was scanned completely", () => {
    expect(counts(run([one], []))).toEqual({ ...NONE, resolved: 1 });
    const reasons = (document: ReturnType<typeof run>) =>
      document.not_compared.map(({ reason }) => reason);
    const inputs = (database: "scanned" | "incomplete" | "not-provided") => ({
      inputs: { database, code: "scanned" as const, "project-config": "scanned" as const },
    });
    expect(reasons(run([one], [], { now: inputs("not-provided") }))).toEqual(["input-not-scanned"]);
    expect(reasons(run([one], [], { now: inputs("incomplete") }))).toEqual(["input-incomplete"]);
    const off = { path: "nightwell.config.json", digest: "sha256:0", rules_off: [] };
    const switched = { ...off, rules_off: [{ id: "db.a.one", reason: "r" }] };
    expect(reasons(run([one], [], { now: { config: switched } }))).toEqual(["rule-off"]);
    expect(run([one], [], { now: { config: off } }).resolved).toHaveLength(1);
    const left = packOf(PACK.rules.filter(({ id }) => id !== "db.a.one"));
    expect(reasons(run([one], [], { oldPack: PACK, pack: left }))).toEqual(["stale"]);
    const baseline = baselineOf(reportOf([one]));
    baseline.inputs.database = { status: "not-scanned", gaps: [] };
    const document = compare({ baseline, report: reportOf([]), pack: PACK, failOn: "portable" });
    expect(reasons({ ...document })).toEqual(["input-not-in-baseline"]);
  });

  test("a finding of an input the baseline never scanned is not new", () => {
    const before = {
      inputs: {
        database: "not-provided" as const,
        code: "scanned" as const,
        "project-config": "scanned" as const,
      },
    };
    const document = run([], [one], { before });
    expect(document.not_compared).toEqual([
      { id: one.id, rule_id: "db.a.one", reason: "input-not-in-baseline" },
    ]);
    expect(document.result).toBe("pass");
    expect(document.inputs.database).toEqual({ baseline: "not-scanned", current: "scanned" });
  });

  test("an incomplete input still shows what is new", () => {
    const now = {
      inputs: {
        database: "incomplete" as const,
        code: "scanned" as const,
        "project-config": "scanned" as const,
      },
    };
    expect(run([], [one], { now }).result).toBe("fail");
  });
});

describe("threshold", () => {
  const easy = inDatabase("db.a.easy", "t", "portable");
  const hard = inDatabase("db.a.two", "t", "needs-redesign");

  test("fails from the threshold up, and portable only when it says so", () => {
    expect(run([], [easy]).result).toBe("pass");
    expect(run([], [easy], { failOn: "portable" }).result).toBe("fail");
    expect(run([], [one], { failOn: "needs-redesign" }).result).toBe("pass");
    expect(run([], [hard], { failOn: "needs-redesign" }).result).toBe("fail");
  });

  test("an experimental finding never fails and is named", () => {
    const document = run([], [inDatabase("db.a.trial", "t")], { failOn: "portable" });
    expect(document.result).toBe("pass");
    expect(document.new).toHaveLength(1);
    expect(document.experimental_rules).toEqual(["db.a.trial"]);
  });

  test("a severity that rose to the threshold is its own list and fails", () => {
    const was = { ...one, severity: "portable" as const };
    const document = run([was], [one]);
    expect(counts(document)).toEqual({ ...NONE, raised: 1 });
    expect(document).toMatchObject({ result: "fail", failing: ["raised"] });
    expect(run([was], [one], { failOn: "needs-redesign" }).unchanged).toHaveLength(1);
    expect(run([one], [was]).unchanged).toHaveLength(1);
    expect(run([was], [suppressed(one)]).unchanged).toHaveLength(1);
  });

  test("a severity that rose with the rule's digest is pack-changed", () => {
    const oldPack = packOf(
      PACK.rules.map((each) =>
        each.id === "db.a.one" ? { ...each, severity: "portable" as const } : each,
      ),
    );
    const document = run([{ ...one, severity: "portable" }], [one], { oldPack });
    expect(counts(document)).toEqual({ ...NONE, pack_changed: 1 });
    expect(document.result).toBe("pass");
  });
});

describe("replaced rules", () => {
  const old = packOf([rule("db.a.old"), rule("code.a.old"), rule("config.a.old")]);
  const retired = [
    { id: "db.a.old", replaced_by: ["db.a.mid"] },
    { id: "db.a.mid", replaced_by: ["db.a.new"] },
    { id: "code.a.old", replaced_by: ["code.a.new"] },
    { id: "config.a.old", replaced_by: ["config.a.new"] },
  ];
  const next = packOf([rule("db.a.new"), rule("code.a.new"), rule("config.a.new")], retired);

  test("a finding answers the entry of the rule it replaced, at the same place", () => {
    const places = (suffix: string) => [
      inDatabase(`db.a.${suffix}`, "t"),
      inCode(`code.a.${suffix}`, "a.ts", 1),
      inCode(`code.a.${suffix}`, "a.ts", 2),
      inConfig(`config.a.${suffix}`, "api.key"),
    ];
    const document = run(places("old"), places("new"), { oldPack: old, pack: next });
    expect(counts(document)).toEqual({ ...NONE, unchanged: 4 });
    const moved = run([inDatabase("db.a.old", "t")], [inDatabase("db.a.new", "u")], {
      oldPack: old,
      pack: next,
    });
    expect(counts(moved)).toEqual({ ...NONE, pack_changed: 1, resolved: 1 });
  });

  test("without a replacement the entry is stale, and a cycle ends", () => {
    const gone = packOf([rule("db.a.new")], [{ id: "db.a.old", replaced_by: [] }]);
    const document = run([inDatabase("db.a.old", "t")], [], { oldPack: old, pack: gone });
    expect(document.not_compared.map(({ reason }) => reason)).toEqual(["stale"]);
    const cycle = packOf(
      [],
      [
        { id: "db.a.x", replaced_by: ["db.a.y"] },
        { id: "db.a.y", replaced_by: ["db.a.x"] },
      ],
    );
    expect(successorsOf(cycle)("db.a.x")).toEqual([]);
    expect(successorsOf(next)("db.a.old")).toEqual(["db.a.new"]);
  });
});

describe("merged and split rules", () => {
  const two = packOf([rule("db.a.o1"), rule("db.a.o2")]);
  const merged = packOf(
    [rule("db.a.new")],
    [
      { id: "db.a.o1", replaced_by: ["db.a.new"] },
      { id: "db.a.o2", replaced_by: ["db.a.new"] },
    ],
  );
  const o1 = inDatabase("db.a.o1", "t");
  const o2 = inDatabase("db.a.o2", "t");
  const into = inDatabase("db.a.new", "t");

  test("a finding answers every entry it matches, and one unsuppressed makes it known", () => {
    for (const before of [
      [o1, o2],
      [suppressed(o1), o2],
      [o1, suppressed(o2)],
    ]) {
      const document = run(before, [into], { oldPack: two, pack: merged });
      expect(counts(document)).toEqual({ ...NONE, unchanged: 1 });
    }
    const folded = packOf([rule("db.a.o1")], [{ id: "db.a.o2", replaced_by: ["db.a.o1"] }]);
    const document = run([o1, o2], [o1], { oldPack: two, pack: folded });
    expect(counts(document)).toEqual({ ...NONE, unchanged: 1 });
  });

  test("one suppressed under the replaced rules alone is pack-changed, not new", () => {
    const document = run([suppressed(o1)], [into], { oldPack: two, pack: merged });
    expect(counts(document)).toEqual({ ...NONE, pack_changed: 1 });
    expect(document.result).toBe("pass");
  });

  test("severity is compared with the highest of the unsuppressed entries", () => {
    const folded = packOf([rule("db.a.o1")], [{ id: "db.a.o2", replaced_by: ["db.a.o1"] }]);
    const low = { ...o2, severity: "portable" as const };
    const options = { oldPack: two, pack: folded };
    // The finding's own id is not in the baseline: the replaced entry alone says what it was.
    expect(counts(run([low], [o1], options))).toEqual({ ...NONE, raised: 1 });
    const both = run([low, { ...o1, severity: "portable" }], [o1], options);
    expect(counts(both)).toEqual({ ...NONE, raised: 1 });
    const high = packOf(
      [rule("db.a.new")],
      [
        { id: "db.a.o1", replaced_by: ["db.a.new"] },
        { id: "db.a.o2", replaced_by: ["db.a.new"] },
      ],
    );
    const mixed = run([{ ...o1, severity: "portable" }, o2], [into], { oldPack: two, pack: high });
    expect(counts(mixed)).toEqual({ ...NONE, unchanged: 1 });
  });

  const calls = packOf([rule("code.a.old")]);
  const split = packOf(
    [rule("code.a.r1"), rule("code.a.r2")],
    [{ id: "code.a.old", replaced_by: ["code.a.r1", "code.a.r2"] }],
  );
  const at = (finding: Finding, line: number): Finding => ({
    ...finding,
    location: { input: "code", file: "a.ts", line, column: 1, symbol: null },
  });

  test("a split rule's calls are counted together, in source order", () => {
    const old = [inCode("code.a.old", "a.ts", 1), inCode("code.a.old", "a.ts", 2)];
    const now = [at(inCode("code.a.r2", "a.ts"), 1), at(inCode("code.a.r1", "a.ts"), 2)];
    const options = { oldPack: calls, pack: split };
    expect(counts(run(old, now, options))).toEqual({ ...NONE, unchanged: 2 });
    const [first, second] = old as [Finding, Finding];
    const held = run([suppressed(first), second], now, options);
    expect(held.pack_changed.map((one) => one.rule_id)).toEqual(["code.a.r2"]);
    expect(held.unchanged.map((one) => one.rule_id)).toEqual(["code.a.r1"]);
    expect(counts(run([first], now, options))).toEqual({
      ...NONE,
      unchanged: 1,
      pack_changed: 1,
    });
  });

  test("a gone entry is rule-off when any of its successors is off", () => {
    const rules_off = [{ id: "db.a.r2", reason: "r" }];
    const config = { path: "nightwell.config.json", digest: "sha256:0", rules_off };
    const next = packOf(
      [rule("db.a.r1"), rule("db.a.r2")],
      [{ id: "db.a.o1", replaced_by: ["db.a.r1", "db.a.r2"] }],
    );
    const document = run([o1], [], { oldPack: two, pack: next, now: { config } });
    expect(document.not_compared.map(({ reason }) => reason)).toEqual(["rule-off"]);
  });

  test("8,000 equal calls in one symbol under a retired rule are looked up quickly", () => {
    const next = packOf([rule("code.a.new")], [{ id: "code.a.old", replaced_by: ["code.a.new"] }]);
    const now = Array.from({ length: 8000 }, (_, i) => inCode("code.a.new", "a.ts", i + 1));
    const baseline = baselineOf(reportOf([inCode("code.a.old", "a.ts", 1)]), calls);
    const start = performance.now();
    const document = compare({ baseline, report: reportOf(now), pack: next, failOn: "portable" });
    // A search of every ordinal for every call takes minutes.
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(document.unchanged).toHaveLength(1);
    expect(document.pack_changed).toHaveLength(7999);
  });
});

describe("ended suppressions and retained entries", () => {
  const two = packOf([rule("db.a.o1"), rule("db.a.o2")]);
  const folded = packOf([rule("db.a.o1")], [{ id: "db.a.o2", replaced_by: ["db.a.o1"] }]);
  const merged = packOf(
    [rule("db.a.new")],
    [
      { id: "db.a.o1", replaced_by: ["db.a.new"] },
      { id: "db.a.o2", replaced_by: ["db.a.new"] },
    ],
  );
  const o1 = inDatabase("db.a.o1", "t");
  const o2 = inDatabase("db.a.o2", "t");
  const partial = {
    inputs: {
      database: "incomplete" as const,
      code: "scanned" as const,
      "project-config": "scanned" as const,
    },
  };
  const judge = (baseline: ReturnType<typeof baselineOf>, now: Finding[], pack: RulePack) =>
    compare({ baseline, report: reportOf(now), pack, failOn: "needs-replacement" });
  const retained = (before: Finding[], oldPack: RulePack, pack: RulePack) =>
    makeBaseline(reportOf([], partial), pack, baselineOf(reportOf(before), oldPack)).baseline;

  test("its own suppressed entry decides over an accepted folded one", () => {
    const document = run([suppressed(o1), o2], [o1], { oldPack: two, pack: folded });
    expect(counts(document)).toEqual({ ...NONE, new: 1 });
    expect(document.result).toBe("fail");
  });

  test("the highest severity counts, wherever its entry comes", () => {
    const [first, second] = [o1, o2].sort((a, b) => (a.id < b.id ? -1 : 1)) as [Finding, Finding];
    const before = [{ ...first, severity: "portable" as const }, second];
    const into = inDatabase("db.a.new", "t");
    const document = run(before, [into], { oldPack: two, pack: merged });
    expect(counts(document)).toEqual({ ...NONE, unchanged: 1 });
  });

  test("a suppression that ends under a rule recorded as it is now makes the tie new", () => {
    const old = packOf([rule("db.a.old")]);
    const next = packOf([rule("db.a.new")], [{ id: "db.a.old", replaced_by: ["db.a.new"] }]);
    const baseline = retained([suppressed(inDatabase("db.a.old", "t"))], old, next);
    const document = judge(baseline, [inDatabase("db.a.new", "t")], next);
    expect(document.new).toHaveLength(1);
    expect(document.result).toBe("fail");
  });

  test("a retained entry remembers its rule, so a severity the pack raised is pack-changed", () => {
    const low = packOf([rule("db.a.one", "portable"), rule("db.a.x")]);
    const high = packOf([rule("db.a.one"), rule("db.a.x")]);
    const was = inDatabase("db.a.one", "t", "portable");
    const first = retained([was], low, high);
    // A second partial update keeps what the entry says of its rule.
    const again = makeBaseline(reportOf([], partial), high, first).baseline;
    for (const baseline of [first, again]) {
      expect(baseline.findings[0]?.rule_digest).toBe(ruleDigest(rule("db.a.one", "portable")));
      expect(parseBaseline(canonicalJson(baseline))).toEqual(baseline);
      const document = judge(baseline, [one], high);
      expect(document.pack_changed).toHaveLength(1);
      expect(document.result).toBe("pass");
      // A new tie of the rule is judged by the recorded rule alone.
      expect(judge(baseline, [inDatabase("db.a.one", "other")], high).new).toHaveLength(1);
    }
    // Found again, the entry says it no longer; with the same pack it never does.
    expect(makeBaseline(reportOf([one]), high, first).baseline.findings[0]).not.toHaveProperty(
      "rule_digest",
    );
    expect(retained([was], low, low).findings[0]).not.toHaveProperty("rule_digest");
  });

  test("an entry answered through a retired rule is not retained as well", () => {
    const previous = baselineOf(reportOf([o1]), two);
    const into = inDatabase("db.a.new", "t");
    const made = makeBaseline(reportOf([into], partial), merged, previous);
    expect(made.retained).toEqual([]);
    expect(made.baseline.findings.map((entry) => entry.id)).toEqual([into.id]);
  });

  test("two calls on one line are counted by column", () => {
    const calls = packOf([rule("code.a.old")]);
    const split = packOf(
      [rule("code.a.r1"), rule("code.a.r2")],
      [{ id: "code.a.old", replaced_by: ["code.a.r1", "code.a.r2"] }],
    );
    const at = (finding: Finding, column: number): Finding => ({
      ...finding,
      location: { input: "code", file: "a.ts", line: 1, column, symbol: null },
    });
    const before = [suppressed(inCode("code.a.old", "a.ts", 1)), inCode("code.a.old", "a.ts", 2)];
    const now = [at(inCode("code.a.r1", "a.ts"), 9), at(inCode("code.a.r2", "a.ts"), 2)];
    const document = run(before, now, { oldPack: calls, pack: split });
    expect(document.pack_changed.map((entry) => entry.rule_id)).toEqual(["code.a.r2"]);
    expect(document.unchanged.map((entry) => entry.rule_id)).toEqual(["code.a.r1"]);
  });
});

describe("the text of an update", () => {
  const updated = (before: Finding[], oldPack: RulePack, over: Partial<AuditReport> = {}) => {
    const previous = baselineOf(reportOf(before, over), oldPack);
    const document = compareForUpdate({
      previous,
      report: reportOf([one]),
      pack: PACK,
      failOn: "needs-replacement",
    });
    return renderCheckTerminal({ ...document, stale_suppressions: [] });
  };

  test("does not ask to update for what the pack changed", () => {
    const without = packOf(PACK.rules.filter(({ id }) => id !== "db.a.one"));
    const text = updated([], without);
    expect(text).toContain("Changed by the rule pack, not failing (1)");
    expect(text).not.toContain("Review these");
  });

  test("names the findings of a newly covered input as of the previous baseline", () => {
    const inputs = {
      database: "not-provided" as const,
      code: "scanned" as const,
      "project-config": "scanned" as const,
    };
    expect(updated([], PACK, { inputs })).toContain(
      "Not compared, the previous baseline did not cover the input (1)",
    );
  });
});

describe("what a rule detects", () => {
  test("applies_when is part of the digest", () => {
    const plainRule = rule("db.a.one");
    const narrowed = { ...plainRule, applies_when: { all: [plainRule.match] } };
    expect(ruleDigest(narrowed as typeof plainRule)).not.toBe(ruleDigest(plainRule));
  });

  test("an experimental severity that rose does not fail", () => {
    const trial = inDatabase("db.a.trial", "t");
    const document = run([{ ...trial, severity: "portable" }], [trial]);
    expect(document.raised).toHaveLength(1);
    expect(document).toMatchObject({ result: "pass", failing: [] });
  });
});

describe("the text", () => {
  const rendered = (document: ReturnType<typeof run>, verbose = false) =>
    renderCheckTerminal({ ...document, stale_suppressions: [] }, { verbose });

  test("a failure says what to do, and a change by the pack says to review it", () => {
    const failed = rendered(run([], [one]));
    expect(failed).toContain(
      "To pass: remove the tie, suppress it with a reason, or accept it with --update-baseline.",
    );
    expect(failed).not.toContain("Review these");
    const without = packOf(PACK.rules.filter(({ id }) => id !== "db.a.one"));
    const changed = rendered(run([], [one], { oldPack: without }));
    expect(changed).toContain("Review these and update the baseline with --update-baseline.");
    expect(changed).not.toContain("To pass");
  });

  test("--verbose lists the suppressed findings the baseline does not record", () => {
    const document = run([], [suppressed(one)]);
    expect(rendered(document)).not.toContain(one.id);
    expect(rendered(document, true)).toContain(
      `Suppressed and not in the baseline (1)\n  db.a.one  ${one.id}`,
    );
  });
});

describe("the baseline", () => {
  const random = seededRandom(7);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const makers = [
    (n: number) => inDatabase(pick(["db.a.one", "db.a.two", "db.a.trial"]), `t${n}`),
    (n: number) => inCode("code.a.one", `f${n}.ts`),
    (n: number) => inConfig("config.a.one", `k.${n}`),
  ];
  const some = (): Finding[] =>
    Array.from({ length: Math.floor(random() * 8) }, (_, n) => {
      const made = pick(makers)(n);
      return pick([made, made, suppressed(made), suppressed(made, "inline")]);
    });

  test("a report compared with its own baseline is all unchanged, and one more is one new", () => {
    for (let i = 0; i < 200; i++) {
      const findings = some();
      const same = run(findings, findings, { failOn: "portable" });
      expect(counts(same)).toEqual({ ...NONE, unchanged: findings.length });
      const extra = inDatabase("db.a.one", "extra");
      const more = run(findings, [...findings, extra]);
      expect(counts(more)).toEqual({ ...NONE, unchanged: findings.length, new: 1 });
      expect(ids(more.new)).toEqual([extra.id]);
    }
  });

  test("equal scans give equal bytes, which parse, and hold no subject text or file", () => {
    const hostile = "\u001b[2J\u202e<script>";
    const findings = [inDatabase("db.a.one", hostile), inCode("code.a.one", `${hostile}.ts`)];
    const exposed = { values: ["b", "a"], source: "flag" as const };
    const report = reportOf(findings, { exposed_schemas: exposed });
    const later = { ...report, created_at: "2030-01-01T00:00:00.000Z" };
    const text = canonicalJson(baselineOf(report));
    expect(canonicalJson(baselineOf({ ...later, findings: [...findings].reverse() }))).toBe(text);
    expect(text).not.toContain("script");
    expect(parseBaseline(text).exposed_schemas?.values).toEqual(["a", "b"]);
  });

  test("records suppressions, experimental rules and gaps without their reasons", () => {
    const report = reportOf(
      [
        suppressed(one),
        suppressed(inDatabase("db.a.one", "u"), "inline"),
        suppressed(inDatabase("db.a.one", "v"), undefined, true),
        inDatabase("db.a.trial", "t"),
      ],
      {
        coverage: [
          { query: "cron-jobs", status: "no-privilege", rows: 0, detail: "secret words" },
          { query: "code-files", status: "parse-failed", rows: 1, detail: "a.ts" },
          { query: "code-files", status: "parse-failed", rows: 4, detail: "4 more" },
          { query: "project-config", status: "partial", rows: 1, detail: null },
          { query: "roles", status: "complete", rows: 1, detail: null },
        ],
      },
    );
    const baseline = baselineOf(report);
    const by = new Map(baseline.findings.map((entry) => [entry.id, entry]));
    expect(by.get(one.id)?.suppressed).toBe("config");
    expect(baseline.findings.map((entry) => entry.suppressed).sort()).toEqual([
      "config",
      "inline",
      undefined,
      undefined,
    ]);
    expect(baseline.findings.filter((entry) => entry.experimental)).toHaveLength(1);
    expect(baseline.inputs.database.gaps).toEqual([{ query: "cron-jobs", status: "no-privilege" }]);
    expect(baseline.inputs.code.gaps).toEqual([
      { query: "code-files", status: "parse-failed", count: 5 },
    ]);
    expect(baseline.inputs["project-config"].gaps).toHaveLength(1);
    expect(parseBaseline(canonicalJson(baseline)).inputs).toEqual(baseline.inputs);
    expect(canonicalJson(baseline)).not.toContain("secret words");
  });

  test("an input not scanned now keeps its entries and the digests of its rules", () => {
    const code = inCode("code.a.one", "a.ts");
    const previous = baselineOf(reportOf([one, code]));
    const without = reportOf([], {
      inputs: { database: "not-provided", code: "scanned", "project-config": "not-provided" },
      exposed_schemas: null,
    });
    const next = packOf(PACK.rules.map((each) => ({ ...each, category: "extension" as const })));
    const { baseline, kept } = makeBaseline(without, next, previous);
    expect(kept).toEqual(["database", "project-config"]);
    expect(baseline.findings.map((entry) => entry.id)).toEqual([one.id]);
    expect(baseline.inputs.database.status).toBe("scanned");
    expect(baseline.exposed_schemas).toEqual(previous.exposed_schemas);
    const digests = new Map(baseline.pack.rules.map((each) => [each.id, each.digest]));
    expect(digests.get("db.a.one")).toBe(ruleDigest(rule("db.a.one")));
    expect(digests.get("code.a.one")).not.toBe(ruleDigest(rule("code.a.one")));
  });
});

describe("an input scanned incompletely", () => {
  const inputs = {
    database: "scanned" as const,
    code: "incomplete" as const,
    "project-config": "scanned" as const,
  };

  test("keeps the entries not found, and drops what a complete input no longer has", () => {
    const [lost, found] = [inCode("code.a.one", "a.ts"), inCode("code.a.one", "b.ts")];
    const previous = baselineOf(reportOf([one, lost, found]));
    const made = makeBaseline(reportOf([found], { inputs }), PACK, previous);
    expect(made.retained).toEqual([{ input: "code", count: 1 }]);
    expect(made.baseline.findings.map((entry) => entry.id).sort()).toEqual(
      [lost.id, found.id].sort(),
    );
    expect(makeBaseline(reportOf([], { inputs }), PACK, null).retained).toEqual([]);
  });
});

describe("refusals", () => {
  const good = baselineOf(reportOf([one]));
  const entry = good.findings[0];

  test.each([
    ["no JSON", "{"],
    ["too deep", "[".repeat(100)],
    ["another version", { ...good, schema_version: 2 }],
    ["an unknown key", { ...good, created_at: "now" }],
    ["a hostile id", { ...good, findings: [{ ...entry, id: "\u001b[2J" }] }],
    ["a hostile rule id", { ...good, findings: [{ ...entry, rule_id: "a b\u202e" }] }],
    ["a subject", { ...good, findings: [{ ...entry, subject: "public.t" }] }],
    ["a finding twice", { ...good, findings: [entry, entry] }],
    [
      "a rule twice",
      { ...good, pack: { ...good.pack, rules: [...good.pack.rules, good.pack.rules[0]] } },
    ],
  ])("a baseline with %s", (_, value) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    expect(() => parseBaseline(text)).toThrow(/^The gate baseline /);
  });

  test("a check document with a key or a value the form does not have", () => {
    const document = { ...run([], [one]), stale_suppressions: [] };
    for (const wrong of [
      { ...document, extra: 1 },
      { ...document, result: "ok" },
      { ...document, schema_version: 2 },
      { ...document, resolved: [{ id: "x", rule_id: "db.a.one" }] },
      { ...document, not_compared: [{ id: one.id, rule_id: "db.a.one", reason: "why" }] },
    ]) {
      expect(validateDocument("check", wrong)).not.toEqual([]);
    }
  });
});

describe("exposed schemas of a trusted run", () => {
  type Source = "flag" | "config" | "setting" | "project-config" | "assumed";
  const at = (values: string[], source: Source) =>
    reportOf([], { exposed_schemas: { values, source } });
  const trusted = { commit: "0".repeat(40), changes: [], packHeld: () => true };
  const changes = (before: AuditReport, now: AuditReport, over = {}) =>
    compare({
      baseline: baselineOf(before),
      report: now,
      pack: PACK,
      failOn: "portable",
      trusted: { ...trusted, ...over },
    }).gate_changed.map((one) => one.change);
  const before = at(["a", "b"], "flag");

  test.each(["project-config", "assumed"] as const)("%s values that differ fail", (source) => {
    expect(changes(before, at(["a"], source))).toEqual(["exposed-schemas-changed"]);
    expect(changes(before, at(["b", "a", "a"], source))).toEqual([]);
  });

  test.each(["flag", "config", "setting"] as const)("%s values are not the head's", (source) => {
    expect(changes(before, at(["a"], source))).toEqual([]);
  });

  test("never twice, and not without both lists or without a trusted ref", () => {
    const already = [{ change: "exposed-schemas-changed" as const, detail: null }];
    expect(changes(before, at(["a"], "assumed"), { changes: already })).toEqual([
      "exposed-schemas-changed",
    ]);
    const none = reportOf([], { exposed_schemas: null });
    expect(changes(before, none)).toEqual([]);
    expect(changes(none, at(["a"], "assumed"))).toEqual([]);
    const plain = compare({
      baseline: baselineOf(before),
      report: at(["a"], "assumed"),
      pack: PACK,
      failOn: "portable",
    });
    expect(plain.gate_changed).toEqual([]);
  });
});

describe("what a baseline does not cover", () => {
  test("a first tie of the files is new or pack-changed; of the database it is not compared", () => {
    const code = inCode("code.a.one", "web/a.ts");
    const setting = inConfig("config.a.one", "k");
    const without = packOf(PACK.rules.filter(({ id }) => id !== "code.a.one"));
    for (const trusted of [null, { commit: "0".repeat(40), changes: [], packHeld: () => true }]) {
      const baseline = baselineOf(reportOf([]));
      baseline.inputs.code = { status: "not-scanned", gaps: [] };
      baseline.inputs["project-config"] = { status: "not-scanned", gaps: [] };
      const report = reportOf([code, setting]);
      const options = { baseline, report, failOn: "needs-replacement" as const, trusted };
      const document = compare({ ...options, pack: PACK });
      expect(ids(document.new)).toEqual([setting.id, code.id].sort());
      expect(document.not_compared).toEqual([]);
      const older = { ...baseline, pack: baselineOf(reportOf([]), without).pack };
      const changed = compare({ ...options, baseline: older, pack: PACK });
      expect(ids(changed.pack_changed)).toEqual([code.id]);
    }
  });
});

describe("inline directives of the head", () => {
  const inline = (before: Finding[], now: Finding) =>
    compare({
      baseline: baselineOf(reportOf(before)),
      report: reportOf([now]),
      pack: PACK,
      failOn: "needs-replacement",
      trusted: { commit: "0".repeat(40), changes: [], packHeld: () => true },
    }).gate_changed.map(({ change }) => change);

  test("are changes, but for an experimental rule or a tie the ref accepted", () => {
    const code = inCode("code.a.one", "web/a.ts");
    const directive = suppressed(code, "inline");
    expect(inline([], directive)).toEqual(["inline-suppression-added"]);
    expect(inline([suppressed(code)], directive)).toEqual(["inline-suppression-added"]);
    for (const before of [code, directive]) expect(inline([before], directive)).toEqual([]);
    const trial = inDatabase("db.a.trial", "t");
    expect(inline([], suppressed(trial, "inline"))).toEqual([]);
  });
});

describe("coverage gaps the baseline does not record", () => {
  const gap = (query: string, rows: number) => ({
    query,
    status: "partial" as const,
    rows,
    detail: null,
  });
  const added = (
    before: AuditReport["coverage"],
    now: AuditReport["coverage"],
    options: { trusted?: boolean; baseline?: (made: Baseline) => void } = {},
  ) => {
    const baseline = baselineOf(reportOf([], { coverage: before }));
    options.baseline?.(baseline);
    const trusted = { commit: "0".repeat(40), changes: [], packHeld: () => true };
    const document = compare({
      baseline,
      report: reportOf([], { coverage: now }),
      pack: PACK,
      failOn: "needs-replacement",
      ...(options.trusted === false ? {} : { trusted }),
    });
    expect(validateDocument("check", { ...document, stale_suppressions: [] })).toEqual([]);
    expect(document.failing).toEqual(document.gate_changed.length > 0 ? ["gate-changed"] : []);
    return document.gate_changed;
  };
  const change = (detail: string) => ({ change: "coverage-gap-added", detail });

  test("a new gap of the files is a gate change, without its reason or path", () => {
    const now = [gap("code-tracking", 1), { ...gap("project-config", 1), detail: "a: b.toml" }];
    expect(added([], now)).toEqual([
      change("code code-tracking partial"),
      change("project-config project-config partial"),
    ]);
  });

  test("a higher count is one, over all the entries of a query and status", () => {
    const before = [gap("code-tracking", 2)];
    expect(added(before, [gap("code-tracking", 1), gap("code-tracking", 2)])).toEqual([
      change("code code-tracking partial"),
    ]);
  });

  test("an equal count, a lower one and a gap that went away change nothing", () => {
    const before = [gap("code-tracking", 2), gap("code-files", 1)];
    expect(added(before, before)).toEqual([]);
    expect(added(before, [gap("code-tracking", 1)])).toEqual([]);
    expect(added(before, [])).toEqual([]);
  });

  test("an input the baseline has not scanned is not compared", () => {
    const unscanned = (made: Baseline): void => {
      made.inputs.code = { status: "not-scanned", gaps: [] };
    };
    expect(added([], [gap("code-tracking", 1)], { baseline: unscanned })).toEqual([]);
  });

  test("without a trusted ref there is no gate change", () => {
    expect(added([], [gap("code-tracking", 1)], { trusted: false })).toEqual([]);
  });

  test("a database gap has no count: only a new query and status is one", () => {
    const before = [gap("cron-jobs", 1)];
    expect(added(before, [gap("cron-jobs", 9)])).toEqual([]);
    expect(added(before, [gap("cron-jobs", 1), gap("roles", 1)])).toEqual([
      change("database roles partial"),
    ]);
    expect(baselineOf(reportOf([], { coverage: before })).inputs.database.gaps).toEqual([
      { query: "cron-jobs", status: "partial" },
    ]);
  });

  test("the schema asks a count of the files' gaps and refuses one of the database's", () => {
    const report = reportOf([], { coverage: [gap("cron-jobs", 1), gap("code-files", 1)] });
    const made = baselineOf(report);
    expect(validateDocument("baseline", made)).toEqual([]);
    const without = structuredClone(made);
    delete without.inputs.code.gaps[0]?.count;
    expect(validateDocument("baseline", without)).not.toEqual([]);
    const counted = structuredClone(made);
    for (const one of counted.inputs.database.gaps) one.count = 1;
    expect(validateDocument("baseline", counted)).not.toEqual([]);
  });
});
