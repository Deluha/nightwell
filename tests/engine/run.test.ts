import { describe, expect, test } from "vitest";
import { MESSAGE_PLACEHOLDERS } from "../../src/engine/pack.ts";
import { runRules } from "../../src/engine/run.ts";
import {
  CATEGORIES,
  PROPAGATING_CATEGORIES,
  type Confidence,
  type Target,
} from "../../src/model/enumerations.ts";
import type { Fact, FactBase, FactKind } from "../../src/model/facts.ts";
import { findingId, type Subject } from "../../src/model/finding.ts";
import type { Matcher, Rule, RulePack } from "../../src/model/rule.ts";
import { NO_DIGEST } from "./build.ts";

const rule = (id: string, match: Matcher, extra: Partial<Rule> = {}): Rule => ({
  id,
  title: "t",
  area: "auth",
  category: "function-call",
  severity: "needs-replacement",
  tie_kind: "open-source-service",
  status: "stable",
  since: "0.1.0",
  verified: "2026-12-02",
  component: { name: "c", licence: "l" },
  rationale: "r",
  resolution: "s",
  message: "{subject} uses {matched}",
  sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
  match,
  ...extra,
});
const pack = (...rules: Rule[]): RulePack => ({
  manifest: {
    schema_version: 1,
    pack_version: "0.1.0",
    pack_format_version: 1,
    verified_against: { cli: "1", images: [], sdk: [] },
    platform: {
      connection: { password_placeholders: [], platform_hosts: [], hints: [] },
      managed_schemas: [],
      tooling_schemas: [],
      signature: { schemas: [], roles: [] },
      exposed_schemas_default: ["public"],
      exposed_schemas_setting: "s.schemas",
      hosted_reference: "none",
    },
    files: [],
    changelog: [],
  },
  rules,
  digest: NO_DIGEST,
  external: [],
});
const fact = (
  kind: FactKind,
  value: string,
  confidence: Confidence = "certain",
  target: Target = "static",
): Fact => ({ kind, value, source: "catalog-dependency", confidence, target });
const fn = (name: string, signature = "uuid"): Subject => ({
  kind: "function",
  schema: "app",
  name,
  signature,
  parent: null,
});
const view: Subject = { kind: "view", schema: "app", name: "v", signature: null, parent: null };
const subjectFacts = (subject: Subject, facts: Fact[] = [], exposed = false) => ({
  subject,
  facts,
  exposed,
});

const helper = rule("db.auth.helper", { "calls-routine": { prefix: "auth." } });

describe("runRules", () => {
  const base: FactBase = {
    subjects: [
      subjectFacts(fn("owner"), [fact("calls-routine", "auth.uid")]),
      subjectFacts(fn("middle")),
      subjectFacts(fn("top")),
      subjectFacts(view, [fact("calls-routine", "public.other")]),
    ],
    database: [],
    calls: [
      { caller: fn("middle"), callee: "app.owner", confidence: "certain", target: "static" },
      { caller: fn("top"), callee: "app.middle", confidence: "possible", target: "dynamic" },
    ],
  };

  test("one finding per rule and subject, with the rule's fields and a rendered message", () => {
    const { findings, capped } = runRules(pack(helper), { ...base, calls: [] });
    expect(capped).toBe(false);
    expect(findings).toEqual([
      {
        id: findingId("db.auth.helper", fn("owner")),
        rule_id: "db.auth.helper",
        area: "auth",
        category: "function-call",
        severity: "needs-replacement",
        confidence: "certain",
        tie_kind: "open-source-service",
        target: "static",
        subject: fn("owner"),
        location: { input: "database" },
        evidence: { fact_source: "catalog-dependency", matched: "auth.uid", path: [] },
        message: "app.owner(uuid) uses auth.uid",
        sources: helper.sources,
      },
    ]);
  });

  describe("a rule's own confidence", () => {
    const capRule = (confidence: Confidence) =>
      rule("db.auth.capped", { "calls-routine": { prefix: "auth." } }, { confidence });
    const run = (rule: Rule, value: Confidence) =>
      runRules(pack(rule), {
        subjects: [subjectFacts(fn("owner"), [fact("calls-routine", "auth.uid", value)])],
        database: [],
        calls: [],
      }).findings[0]?.confidence;

    test("caps a certain match", () => {
      expect(run(capRule("probable"), "certain")).toBe("probable");
    });

    test("never raises a weaker match", () => {
      expect(run(capRule("probable"), "possible")).toBe("possible");
      expect(run(capRule("certain"), "probable")).toBe("probable");
    });

    test("leaves the match alone when the rule has none", () => {
      expect(run(helper, "certain")).toBe("certain");
    });
  });

  test("the closure adds a finding for each caller, with the path and the origin's match", () => {
    const { findings } = runRules(pack(helper), base);
    expect(findings.map((f) => f.subject.name)).toEqual(
      [fn("middle"), fn("owner"), fn("top")]
        .map((s) => s.name)
        .sort((a, b) =>
          findingId("db.auth.helper", fn(a)).localeCompare(findingId("db.auth.helper", fn(b))),
        ),
    );
    const top = findings.find((f) => f.subject.name === "top");
    expect(top).toMatchObject({
      id: findingId("db.auth.helper", fn("top")),
      confidence: "possible",
      target: "dynamic",
      evidence: {
        fact_source: "transitive",
        matched: "auth.uid",
        path: ["app.top(uuid)", "app.middle(uuid)", "app.owner(uuid)"],
      },
      message: "app.top(uuid) reaches auth.uid through app.middle(uuid) → app.owner(uuid).",
    });
    expect(findings.find((f) => f.subject.name === "middle")?.confidence).toBe("certain");
  });

  test.each(CATEGORIES.map((category) => [category]))(
    "a finding of the category %s has transitive findings only if the category propagates",
    (category) => {
      const { findings } = runRules(pack(rule("db.auth.helper", helper.match, { category })), base);
      const transitive = findings.filter((f) => f.evidence.fact_source === "transitive");
      const spreads = (PROPAGATING_CATEGORIES as readonly string[]).includes(category);
      expect(transitive.length > 0).toBe(spreads);
      for (const finding of transitive) expect(PROPAGATING_CATEGORIES).toContain(finding.category);
    },
  );

  test("every placeholder the loader accepts is replaced, and no other text is", () => {
    const text = MESSAGE_PLACEHOLDERS.map((name) => `{${name}}`).join(" ");
    const facts: FactBase = {
      subjects: [subjectFacts(fn("owner"), [fact("calls-routine", "auth.uid")])],
      database: [],
      calls: [],
    };
    const { findings } = runRules(
      pack(rule("db.auth.helper", helper.match, { message: text })),
      facts,
    );
    expect(findings[0]?.message).toBe("app.owner(uuid) auth.uid app");
  });

  test("a privilege fact shows as its role in the message, and whole in the evidence", () => {
    const facts: FactBase = {
      subjects: [subjectFacts(fn("owner"), [fact("privilege", "we:ird:EXECUTE")], true)],
      database: [],
      calls: [],
    };
    const exposed = rule(
      "db.rest.exposed",
      { privilege: { role: { exact: ["we:ird"] }, privilege: ["EXECUTE"] } },
      { message: "{subject} is executable by the role {matched}" },
    );
    const { findings } = runRules(pack(exposed), facts);
    expect(findings[0]?.message).toBe("app.owner(uuid) is executable by the role we:ird");
    expect(findings[0]?.evidence.matched).toBe("we:ird:EXECUTE");
  });

  test("applies_when gates a rule on the database-wide facts", () => {
    const gated = (value: string) =>
      rule(
        "db.auth.gated",
        { "subject-kind": ["view"] },
        { applies_when: { extension: { exact: value } } },
      );
    const facts: FactBase = { ...base, database: [fact("extension", "pg_net")] };
    expect(runRules(pack(gated("pg_net")), facts).findings).toHaveLength(1);
    expect(runRules(pack(gated("pg_cron")), facts).findings).toEqual([]);
  });

  test("a match with no evidence reports the subject and the catalog as its source", () => {
    const { findings } = runRules(pack(rule("db.auth.kind", { "subject-kind": ["view"] })), base);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      evidence: { fact_source: "catalog-dependency", matched: "app.v", path: [] },
      message: "app.v uses app.v",
      confidence: "certain",
    });
  });

  test("a placeholder inside a matched value is not expanded again", () => {
    const facts: FactBase = {
      ...base,
      subjects: [subjectFacts(fn("f"), [fact("calls-routine", "auth.{subject}")])],
      calls: [],
    };
    expect(runRules(pack(helper), facts).findings[0]?.message).toBe(
      "app.f(uuid) uses auth.{subject}",
    );
  });

  test("a function without a signature, and a template without placeholders", () => {
    const bare: Subject = { ...fn("g"), signature: null };
    const facts: FactBase = {
      ...base,
      subjects: [subjectFacts(bare, [fact("calls-routine", "auth.x")])],
      calls: [],
    };
    const plain = rule("db.auth.helper", helper.match, { message: "fixed text" });
    expect(runRules(pack(helper), facts).findings[0]?.message).toBe("app.g uses auth.x");
    expect(runRules(pack(plain), facts).findings[0]?.message).toBe("fixed text");
  });

  test("findings are sorted by area, rule id, then id; deprecated rules still run", () => {
    const rules = [
      rule("db.zeta.b", { "subject-kind": ["view"] }, { area: "database" }),
      rule("db.auth.old", { "subject-kind": ["view"] }, { status: "deprecated" }),
      rule("db.auth.a", { "subject-kind": ["view", "function"] }),
    ];
    const { findings } = runRules(pack(...rules), base);
    expect(findings.map((f) => `${f.area} ${f.rule_id}`)).toEqual([
      ...Array<string>(4).fill("auth db.auth.a"),
      "auth db.auth.old",
      "database db.zeta.b",
    ]);
    const ids = findings.filter((f) => f.rule_id === "db.auth.a").map((f) => f.id);
    expect(ids).toEqual([...ids].sort());
  });

  test("a rule that does not match anything gives nothing, and an empty pack gives nothing", () => {
    expect(runRules(pack(rule("db.auth.none", { extension: { exact: "x" } })), base)).toEqual({
      findings: [],
      capped: false,
    });
    expect(runRules(pack(), base).findings).toEqual([]);
  });
});
