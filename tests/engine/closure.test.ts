import { describe, expect, test } from "vitest";
import { propagate } from "../../src/engine/closure.ts";
import {
  CATEGORIES,
  PROPAGATING_CATEGORIES,
  type Category,
  type Confidence,
  type Target,
} from "../../src/model/enumerations.ts";
import type { FactBase } from "../../src/model/facts.ts";
import type { Subject } from "../../src/model/finding.ts";

interface Item {
  rule_id: string;
  category: Category;
  subject: Subject;
  confidence: Confidence;
  target: Target;
  evidence: { path: string[] };
}

const fn = (name: string, signature: string | null = null): Subject => ({
  kind: "function",
  schema: "s",
  name,
  signature,
  parent: null,
});
const policy = (name: string): Subject => ({
  kind: "policy",
  schema: "s",
  name,
  signature: null,
  parent: "s.t",
});
const direct = (subject: Subject, extra: Partial<Item> = {}): Item => ({
  rule_id: "db.x.y",
  category: "function-call",
  subject,
  confidence: "certain",
  target: "static",
  evidence: { path: [] },
  ...extra,
});
const call = (
  caller: Subject,
  callee: string,
  confidence: Confidence = "certain",
  target: Target = "static",
): FactBase["calls"][number] => ({ caller, callee, confidence, target });
const make = (
  origin: Item,
  caller: Subject,
  path: string[],
  confidence: Confidence,
  target: Target,
): Item => ({
  ...origin,
  subject: caller,
  confidence,
  target,
  evidence: { path },
});
const summary = (items: Item[]): string[] =>
  items.map((i) => `${i.subject.name} ${i.confidence} ${i.target} ${i.evidence.path.join(">")}`);

describe("propagate", () => {
  test("a chain of three reaches every caller, caller first", () => {
    const { findings, capped } = propagate(
      [direct(fn("a"))],
      [call(fn("b"), "s.a"), call(fn("c"), "s.b"), call(policy("p"), "s.c")],
      make,
    );
    expect(capped).toBe(false);
    expect(summary(findings)).toEqual([
      "b certain static s.b>s.a",
      "c certain static s.c>s.b>s.a",
      "p certain static s.t.p>s.c>s.b>s.a",
    ]);
  });

  test("a diamond gives the top caller one finding", () => {
    const { findings } = propagate(
      [direct(fn("d"))],
      [
        call(fn("b"), "s.d"),
        call(fn("c"), "s.d"),
        call(policy("top"), "s.b"),
        call(policy("top"), "s.c"),
      ],
      make,
    );
    expect(summary(findings).filter((s) => s.startsWith("top"))).toEqual([
      "top certain static s.t.top>s.b>s.d",
    ]);
    expect(findings).toHaveLength(3);
  });

  test("a cycle ends and does not derive a finding for the origin", () => {
    const { findings } = propagate(
      [direct(fn("a"))],
      [call(fn("b"), "s.a"), call(fn("a"), "s.b"), call(fn("c"), "s.c"), call(fn("c"), "s.b")],
      make,
    );
    expect(summary(findings)).toEqual(["b certain static s.b>s.a", "c certain static s.c>s.b>s.a"]);
  });

  test("the weakest edge or origin sets the confidence", () => {
    const calls = [
      call(fn("b"), "s.a", "probable"),
      call(fn("c"), "s.b", "possible"),
      call(fn("e"), "s.a"),
    ];
    expect(summary(propagate([direct(fn("a"))], calls, make).findings)).toEqual([
      "b probable static s.b>s.a",
      "c possible static s.c>s.b>s.a",
      "e certain static s.e>s.a",
    ]);
    expect(
      summary(propagate([direct(fn("a"), { confidence: "probable" })], calls, make).findings),
    ).toEqual([
      "b probable static s.b>s.a",
      "c possible static s.c>s.b>s.a",
      "e probable static s.e>s.a",
    ]);
    expect(
      propagate([direct(fn("a"), { confidence: "possible" })], calls, make).findings.map(
        (f) => f.confidence,
      ),
    ).toEqual(["possible", "possible", "possible"]);
  });

  test("a stronger long chain beats a weaker short one", () => {
    const calls = [
      call(policy("p"), "s.a", "possible"),
      call(policy("p"), "s.b"),
      call(fn("b"), "s.a"),
    ];
    expect(summary(propagate([direct(fn("a"))], calls, make).findings)).toEqual([
      "b certain static s.b>s.a",
      "p certain static s.t.p>s.b>s.a",
    ]);
  });

  test("equal strength: the shorter path, then the smaller path", () => {
    const calls = [
      call(policy("p"), "s.m1"),
      call(policy("p"), "s.m2"),
      call(fn("m1"), "s.a"),
      call(fn("m2"), "s.a"),
      call(policy("q"), "s.long"),
      call(policy("q"), "s.a"),
      call(fn("long"), "s.m1"),
    ];
    expect(summary(propagate([direct(fn("a"))], calls, make).findings)).toEqual([
      "long certain static s.long>s.m1>s.a",
      "m1 certain static s.m1>s.a",
      "m2 certain static s.m2>s.a",
      "p certain static s.t.p>s.m1>s.a",
      "q certain static s.t.q>s.a",
    ]);
  });

  test("a dynamic edge or origin makes the finding dynamic; otherwise the origin's target", () => {
    const calls = [
      call(fn("b"), "s.a", "certain", "dynamic"),
      call(fn("c"), "s.b"),
      call(fn("e"), "s.a"),
    ];
    expect(summary(propagate([direct(fn("a"))], calls, make).findings)).toEqual([
      "b certain dynamic s.b>s.a",
      "c certain dynamic s.c>s.b>s.a",
      "e certain static s.e>s.a",
    ]);
    expect(
      summary(
        propagate([direct(fn("a"), { target: "dynamic" })], [call(fn("e"), "s.a")], make).findings,
      ),
    ).toEqual(["e certain dynamic s.e>s.a"]);
    expect(
      summary(
        propagate([direct(fn("a"), { target: "unknown" })], [call(fn("e"), "s.a")], make).findings,
      ),
    ).toEqual(["e certain unknown s.e>s.a"]);
    // A static and a dynamic call of the same callee: the static one counts.
    expect(
      summary(
        propagate(
          [direct(fn("a"))],
          [call(fn("e"), "s.a", "certain", "dynamic"), call(fn("e"), "s.a")],
          make,
        ).findings,
      ),
    ).toEqual(["e certain static s.e>s.a"]);
  });

  test("two overloads: the smaller path text decides, the targets follow it", () => {
    const calls = [
      call(fn("m", "x"), "s.a", "certain", "dynamic"),
      call(fn("m", "y"), "s.a"),
      call(policy("p"), "s.m"),
    ];
    const findings = propagate([direct(fn("a"))], calls, make).findings;
    expect(findings.find((f) => f.subject.name === "p")?.evidence.path).toEqual([
      "s.t.p",
      "s.m(x)",
      "s.a",
    ]);
    expect(findings.find((f) => f.subject.name === "p")?.target).toBe("dynamic");
  });

  test("per rule and caller one finding; a caller with its own direct finding gets none", () => {
    const calls = [
      call(policy("p"), "s.a"),
      call(policy("p"), "s.b"),
      call(fn("b"), "s.a", "possible"),
    ];
    const findings = propagate(
      [
        direct(fn("a")),
        direct(fn("b"), { confidence: "probable" }),
        direct(fn("a"), { rule_id: "db.x.z" }),
        direct(policy("skipped")),
        direct(policy("q")),
      ],
      [...calls, call(policy("q"), "s.a")],
      make,
    ).findings;
    const byRule = (rule: string): string[] => summary(findings.filter((f) => f.rule_id === rule));
    expect(byRule("db.x.y")).toEqual(["p certain static s.t.p>s.a"]);
    expect(byRule("db.x.z")).toEqual([
      "b possible static s.b>s.a",
      "p certain static s.t.p>s.a",
      "q certain static s.t.q>s.a",
    ]);
  });

  test.each(CATEGORIES.map((category) => [category]))(
    "a direct finding of the category %s spreads only if the category propagates",
    (category) => {
      const { findings } = propagate([direct(fn("a"), { category })], [call(fn("b"), "s.a")], make);
      const spreads = (PROPAGATING_CATEGORIES as readonly Category[]).includes(category);
      expect(findings).toHaveLength(spreads ? 1 : 0);
    },
  );

  test("a callee is matched by schema and name, so every overload reaches it", () => {
    const { findings } = propagate(
      [direct(fn("a", "integer"))],
      [call(fn("b", "x"), "s.a"), call(fn("b", "y"), "s.a")],
      make,
    );
    expect(findings).toHaveLength(2);
  });

  test("a subject without a schema is named by its name", () => {
    const bare: Subject = {
      kind: "function",
      schema: null,
      name: "g",
      signature: "",
      parent: null,
    };
    const { findings } = propagate([direct(bare)], [call(fn("a"), "g")], make);
    expect(summary(findings)).toEqual(["a certain static s.a>g()"]);
  });

  test("no direct function finding, no derived finding", () => {
    expect(propagate([direct(policy("p"))], [call(fn("a"), "s.p")], make)).toEqual({
      findings: [],
      capped: false,
    });
  });

  test("the cap stops the closure and says so", () => {
    const calls = ["b", "c", "d", "e"].map((name) => call(fn(name), "s.a"));
    const capped = propagate([direct(fn("a"))], calls, make, 3);
    expect(capped.capped).toBe(true);
    expect(capped.findings).toHaveLength(3);
    const exact = propagate([direct(fn("a"))], calls, make, 4);
    expect(exact.capped).toBe(false);
    expect(exact.findings).toHaveLength(4);
    // A better path for a kept caller still replaces it at the cap.
    const replaced = propagate(
      [direct(fn("a"), { confidence: "probable" }), direct(fn("a", "x"), { rule_id: "db.x.y" })],
      [call(fn("b"), "s.a")],
      make,
      1,
    );
    expect(replaced.capped).toBe(false);
    expect(replaced.findings.map((f) => f.confidence)).toEqual(["certain"]);
  });
});
