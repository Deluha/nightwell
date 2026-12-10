// Live: needs the started fixture database and NIGHTWELL_LIVE=1. The connection string comes from
// NIGHTWELL_FIXTURE_DATABASE_URL and defaults to the local fixture. Live tests may name platform
// identifiers that src/ may not.
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { beforeAll, describe, expect, test } from "vitest";
import { collectSnapshot } from "../../src/collect/collect.ts";
import { propagate } from "../../src/engine/closure.ts";
import { extractFacts } from "../../src/engine/facts.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import type { Category, Confidence, Target } from "../../src/model/enumerations.ts";
import type { Fact, FactBase, SubjectFacts } from "../../src/model/facts.ts";
import type { Subject } from "../../src/model/finding.ts";

const URL_TEXT = FIXTURE_DATABASE_URL;
const MANAGED = loadRulePack().manifest.platform.managed_schemas;

function find(base: FactBase, kind: string, name: string): SubjectFacts {
  const found = base.subjects.find((s) => s.subject.kind === kind && s.subject.name === name);
  if (found === undefined) throw new Error(`no ${kind} ${name}`);
  return found;
}

const has = (
  facts: Fact[],
  kind: string,
  value: string,
  source: string,
  confidence: string,
  target = "static",
): boolean =>
  facts.some(
    (f) =>
      f.kind === kind &&
      f.value === value &&
      f.source === source &&
      f.confidence === confidence &&
      f.target === target,
  );

describe.skipIf(process.env["NIGHTWELL_LIVE"] !== "1")("facts of the fixture", () => {
  let base: FactBase;

  beforeAll(async () => {
    const snapshot = await collectSnapshot({
      connectionString: URL_TEXT,
      keptStrings: { exact: ["request.jwt.claims"], prefix: ["request.jwt.claim."] },
      roleNames: ["anon", "authenticated", "service_role"],
      keptSettingValues: [],
      toolVersion: "dev",
    });
    base = extractFacts(snapshot, {
      exposedSchemas: ["public"],
      managedSchemas: MANAGED,
      toolingSchemas: [],
    });
  });

  test("a policy that calls the uid helper has it from both sources", () => {
    const { facts } = find(base, "policy", "members_select_own");
    expect(has(facts, "calls-routine", "auth.uid", "catalog-dependency", "certain")).toBe(true);
    expect(has(facts, "calls-routine", "auth.uid", "token-stream", "certain")).toBe(true);
  });

  test("a PL/pgSQL body is probable", () => {
    const { facts } = find(base, "function", "add_bottle");
    expect(has(facts, "calls-routine", "auth.uid", "token-stream", "probable")).toBe(true);
  });

  test("dynamic SQL is possible and dynamic", () => {
    const { facts } = find(base, "function", "count_rows");
    expect(has(facts, "calls-routine", "auth.uid", "token-stream", "possible", "dynamic")).toBe(
      true,
    );
  });

  test("a foreign key references the platform table", () => {
    const { facts } = find(base, "constraint", "members_user_id_fkey");
    expect(facts.some((f) => f.kind === "references-relation" && f.value === "auth.users")).toBe(
      true,
    );
  });

  test("a trigger on a managed table is a subject; in pg_catalog only extensions are", () => {
    expect(find(base, "trigger", "on_auth_user_created").subject.schema).toBe("auth");
    const system = base.subjects.filter((s) => s.subject.schema === "pg_catalog");
    expect(system.map((s) => s.subject.kind)).toEqual(system.map(() => "extension"));
    expect(find(base, "extension", "pg_cron").subject.schema).toBe("pg_catalog");
  });

  test("a policy that reads the request setting", () => {
    const { facts } = find(base, "policy", "members_select_own_setting");
    expect(has(facts, "reads-setting", "request.jwt.claims", "token-stream", "certain")).toBe(true);
  });

  test("the closure reaches the policies that call the definer function", () => {
    const origin = find(base, "function", "is_cellar_member").subject;
    expect(origin.schema).toBe("app_private");
    interface Item {
      rule_id: string;
      category: Category;
      subject: Subject;
      confidence: Confidence;
      target: Target;
      evidence: { path: string[] };
    }
    const seed: Item = {
      rule_id: "db.synthetic.helper",
      category: "function-call",
      subject: origin,
      confidence: "certain",
      target: "static",
      evidence: { path: [] },
    };
    const { findings, capped } = propagate(
      [seed],
      base.calls,
      (o, caller, path, confidence, target) => ({
        ...o,
        subject: caller,
        confidence,
        target,
        evidence: { path },
      }),
    );
    expect(capped).toBe(false);
    const reached = findings.filter((f) => f.subject.kind === "policy").map((f) => f.subject.name);
    for (const name of [
      "cellars_select_member",
      "bottles_select_member",
      "bottles_update_member",
      "tasting_notes_select_member",
      "shelves_select_member",
    ]) {
      expect(reached).toContain(name);
    }
    const one = findings.find((f) => f.subject.name === "cellars_select_member");
    expect(one?.evidence.path).toEqual([
      "public.cellars.cellars_select_member",
      "app_private.is_cellar_member(cellar uuid)",
    ]);
    expect(one?.confidence).toBe("certain");
  });
});
