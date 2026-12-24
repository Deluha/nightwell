import { describe, expect, test } from "vitest";
import { evaluate, globMatches, valueMatches, type MatchInput } from "../../src/engine/match.ts";
import type { Confidence, FactSource, Target } from "../../src/model/enumerations.ts";
import type { Fact, FactKind } from "../../src/model/facts.ts";
import type { Subject } from "../../src/model/finding.ts";
import type { Matcher } from "../../src/model/rule.ts";
import { seededRandom } from "../collect/random.ts";

const fact = (
  kind: FactKind,
  value: string,
  confidence: Confidence = "certain",
  target: Target = "static",
  source: FactSource = "catalog-dependency",
): Fact => ({ kind, value, source, confidence, target });
const table: Subject = {
  kind: "table",
  schema: "public",
  name: "t",
  signature: null,
  parent: null,
};
const input = (facts: Fact[], exposed = false): MatchInput => ({ subject: table, facts, exposed });

describe("glob", () => {
  test("* is any run and ? is one character; nothing else is special", () => {
    expect(globMatches("auth.*", "auth.uid")).toBe(true);
    expect(globMatches("auth.*", "auth.")).toBe(true);
    expect(globMatches("a?c", "abc")).toBe(true);
    expect(globMatches("a?c", "ac")).toBe(false);
    expect(globMatches("a?c", "a😀c")).toBe(true);
    expect(globMatches("*a*b*", "xxaxxbxx")).toBe(true);
    expect(globMatches("*a*b*", "xxbxxaxx")).toBe(false);
    expect(globMatches("a.c", "abc")).toBe(false);
    expect(globMatches("[ab]+", "a")).toBe(false);
    expect(globMatches("[ab]+", "[ab]+")).toBe(true);
    expect(globMatches("", "")).toBe(true);
    expect(globMatches("", "a")).toBe(false);
    expect(globMatches("abc", "ab")).toBe(false);
  });

  test("* matches everything", () => {
    const random = seededRandom(7);
    for (let i = 0; i < 200; i++) {
      const text = Array.from({ length: Math.floor(random() * 20) }, () =>
        String.fromCodePoint(Math.floor(random() * 0x3000)),
      ).join("");
      expect(globMatches("*", text)).toBe(true);
      expect(globMatches("**", text)).toBe(true);
    }
  });

  test("a pattern without `?` answers as the walk over characters does", () => {
    const random = seededRandom(11);
    const word = (letters: string, longest: number): string =>
      Array.from(
        { length: Math.floor(random() * longest) },
        () => letters[Math.floor(random() * letters.length)],
      ).join("");
    for (let i = 0; i < 5000; i++) {
      const glob = word("ab*", 7);
      const text = word("ab", 9);
      const expected = new RegExp(`^${glob.replaceAll("*", ".*")}$`).test(text);
      expect(globMatches(glob, text), `${glob} ${text}`).toBe(expected);
    }
  });

  test("a hostile pattern finishes quickly", () => {
    const started = performance.now();
    expect(globMatches("*a".repeat(2000) + "b", "a".repeat(4000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("value specs", () => {
  test("exact, prefix and glob, each one string or a list", () => {
    expect(valueMatches({ exact: "a" }, "a")).toBe(true);
    expect(valueMatches({ exact: "a" }, "ab")).toBe(false);
    expect(valueMatches({ exact: ["a", "b"] }, "b")).toBe(true);
    expect(valueMatches({ prefix: "au" }, "auth")).toBe(true);
    expect(valueMatches({ prefix: ["x", "au"] }, "auth")).toBe(true);
    expect(valueMatches({ prefix: "au" }, "xauth")).toBe(false);
    expect(valueMatches({ glob: ["x*", "a?th"] }, "auth")).toBe(true);
    expect(valueMatches({ glob: "x*" }, "auth")).toBe(false);
  });
});

describe("fact matchers", () => {
  test("a fact kind matches facts of that kind only", () => {
    const facts = [fact("in-schema", "auth"), fact("names-role", "auth")];
    expect(evaluate({ "in-schema": { exact: "auth" } }, input(facts))?.evidence).toBe(facts[0]);
    expect(evaluate({ "calls-routine": { exact: "auth" } }, input(facts))).toBeNull();
    expect(evaluate({ "in-schema": { exact: "x" } }, input(facts))).toBeNull();
  });

  test("the strongest fact is taken: confidence, then target, then source", () => {
    const weak = fact("calls-routine", "a.f", "possible");
    const probable = fact("calls-routine", "a.f", "probable", "dynamic", "token-stream");
    const dynamic = fact("calls-routine", "a.f", "certain", "dynamic");
    const token = fact("calls-routine", "a.f", "certain", "static", "token-stream");
    const transitive = fact("calls-routine", "a.f", "certain", "static", "transitive");
    const catalog = fact("calls-routine", "a.f", "certain", "static", "catalog-dependency");
    const matcher: Matcher = { "calls-routine": { exact: "a.f" } };
    const take = (...facts: Fact[]) => evaluate(matcher, input(facts));
    expect(take(weak, probable)?.evidence).toBe(probable);
    expect(take(probable, dynamic)?.evidence).toBe(dynamic);
    expect(take(dynamic, transitive, token)?.evidence).toBe(token);
    expect(take(transitive, token, catalog)?.evidence).toBe(catalog);
    expect(take(token, transitive)?.evidence).toBe(token);
    const first = fact("calls-routine", "a.f");
    expect(take(first, fact("calls-routine", "a.f"))?.evidence).toBe(first);
    expect(take(catalog)).toEqual({ confidence: "certain", target: "static", evidence: catalog });
  });

  test("privilege matches the role and the privilege of role:PRIV", () => {
    const facts = [fact("privilege", "anon:SELECT"), fact("privilege", "my:role:EXECUTE")];
    const spec = (role: string, privilege: string[]): Matcher => ({
      privilege: { role: { glob: role }, privilege },
    });
    expect(evaluate(spec("a*", ["SELECT"]), input(facts))?.evidence).toBe(facts[0]);
    expect(evaluate(spec("a*", ["INSERT", "SELECT"]), input(facts))).not.toBeNull();
    expect(evaluate(spec("a*", ["EXECUTE"]), input(facts))).toBeNull();
    expect(evaluate(spec("my:role", ["EXECUTE"]), input(facts))?.evidence).toBe(facts[1]);
    expect(evaluate(spec("*", ["USAGE"]), input([fact("privilege", "nocolon")]))).toBeNull();
  });

  test("subject-kind and exposed-schema are certain, static and have no evidence", () => {
    const certain = { confidence: "certain", target: "static", evidence: null };
    expect(evaluate({ "subject-kind": ["view", "table"] }, input([]))).toEqual(certain);
    expect(evaluate({ "subject-kind": ["view"] }, input([]))).toBeNull();
    const none = { subject: null, facts: [], exposed: false };
    expect(evaluate({ "subject-kind": ["table"] }, none)).toBeNull();
    expect(evaluate({ "exposed-schema": true }, input([], true))).toEqual(certain);
    expect(evaluate({ "exposed-schema": true }, input([], false))).toBeNull();
    expect(evaluate({ "exposed-schema": false }, input([], false))).toEqual(certain);
  });

  test("a matcher with no known key does not match", () => {
    expect(evaluate({} as Matcher, input([]))).toBeNull();
  });
});

describe("combinators", () => {
  const a = fact("in-schema", "a", "probable");
  const b = fact("calls-routine", "b", "possible", "dynamic");
  const c = fact("references-relation", "c", "possible");
  const facts = [a, b, c];
  const inA: Matcher = { "in-schema": { exact: "a" } };
  const callsB: Matcher = { "calls-routine": { exact: "b" } };
  const refC: Matcher = { "references-relation": { exact: "c" } };
  const kind: Matcher = { "subject-kind": ["table"] };

  test("all needs every child, takes the weakest confidence and any dynamic target", () => {
    expect(evaluate({ all: [inA, { extension: { exact: "x" } }] }, input(facts))).toBeNull();
    expect(evaluate({ all: [inA, callsB] }, input(facts))).toEqual({
      confidence: "possible",
      target: "dynamic",
      evidence: b,
    });
    expect(evaluate({ all: [kind, inA] }, input(facts))).toEqual({
      confidence: "probable",
      target: "static",
      evidence: a,
    });
  });

  test("all takes the evidence of the weakest child, the first with evidence on a tie", () => {
    expect(evaluate({ all: [inA, refC, callsB] }, input(facts))?.evidence).toBe(c);
    expect(evaluate({ all: [kind, callsB, refC] }, input(facts))?.evidence).toBe(b);
    expect(evaluate({ all: [kind, kind] }, input(facts))?.evidence).toBeNull();
    const unknown = fact("extension", "e", "certain", "unknown");
    expect(evaluate({ all: [{ extension: { exact: "e" } }, kind] }, input([unknown]))?.target).toBe(
      "unknown",
    );
  });

  test("any takes the strongest matching child", () => {
    expect(evaluate({ any: [callsB, inA, refC] }, input(facts))?.evidence).toBe(a);
    expect(evaluate({ any: [callsB, { extension: { exact: "x" } }] }, input(facts))?.evidence).toBe(
      b,
    );
    expect(evaluate({ any: [{ extension: { exact: "x" } }] }, input(facts))).toBeNull();
    expect(evaluate({ any: [inA, kind] }, input(facts))?.evidence).toBeNull();
  });

  test("not matches when the child does not, certain and static, with no evidence", () => {
    expect(evaluate({ not: inA }, input(facts))).toBeNull();
    expect(evaluate({ not: { extension: { exact: "x" } } }, input(facts))).toEqual({
      confidence: "certain",
      target: "static",
      evidence: null,
    });
  });
});

describe("properties", () => {
  const LEAVES: Matcher[] = [
    { "in-schema": { glob: "a*" } },
    { "calls-routine": { prefix: "b" } },
    { "subject-kind": ["table"] },
    { "exposed-schema": true },
    { extension: { exact: "zzz" } },
    { privilege: { role: { exact: "anon" }, privilege: ["SELECT"] } },
  ];
  const WORDS = ["a", "ab", "b.f", "bc", "anon:SELECT", "anon:INSERT", "zzz", ""];
  const KINDS: FactKind[] = ["in-schema", "calls-routine", "extension", "privilege"];
  const CONFIDENCES: Confidence[] = ["certain", "probable", "possible"];
  const TARGETS: Target[] = ["static", "dynamic", "unknown"];

  test("not(not(m)) agrees with m; all([m]) and any([m]) match exactly when m does", () => {
    const random = seededRandom(11);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    for (let i = 0; i < 500; i++) {
      const facts = Array.from({ length: Math.floor(random() * 5) }, () =>
        fact(pick(KINDS), pick(WORDS), pick(CONFIDENCES), pick(TARGETS)),
      );
      const target = input(facts, random() < 0.5);
      const leaf = pick(LEAVES);
      const m: Matcher = random() < 0.5 ? leaf : { any: [leaf, pick(LEAVES)] };
      const matches = evaluate(m, target) !== null;
      expect(evaluate({ not: { not: m } }, target) !== null).toBe(matches);
      expect(evaluate({ all: [m] }, target) !== null).toBe(matches);
      expect(evaluate({ any: [m] }, target) !== null).toBe(matches);
      expect(evaluate({ all: [m] }, target)?.confidence).toBe(evaluate(m, target)?.confidence);
    }
  });

  test("a glob of * matches every fact of the kind", () => {
    const facts = WORDS.map((word) => fact("in-schema", word));
    expect(evaluate({ "in-schema": { glob: "*" } }, input(facts))).not.toBeNull();
    expect(evaluate({ "in-schema": { glob: "*" } }, input([]))).toBeNull();
  });
});

describe("a glob that holds half a surrogate pair", () => {
  // U+1F600 is one character, so neither of its halves is in it.
  test.each(["*\ud83d*", "\ud83d*", "*\ude00"])("%j matches no part of a character", (glob) => {
    expect(globMatches(glob, "\u{1f600}")).toBe(false);
  });
});
