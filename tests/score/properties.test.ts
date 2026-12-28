import { describe, expect, test } from "vitest";
import { extractFacts } from "../../src/engine/facts.ts";
import { FEATURE_AREAS } from "../../src/model/areas.ts";
import { BANDS, CONFIDENCES, TIE_KINDS, TIE_SEVERITIES } from "../../src/model/enumerations.ts";
import {
  defaultPrivilegeSubject,
  grantSubject,
  type Finding,
  type Subject,
} from "../../src/model/finding.ts";
import type { Score } from "../../src/model/score.ts";
import { computeShares } from "../../src/score/compute.ts";
import { loadScoreDefinition } from "../../src/score/load.ts";
import { seededRandom } from "../collect/random.ts";
import { emptySnapshot, policy, relation, routine } from "../engine/build.ts";
import { dbFinding, scoreOf } from "./build.ts";

const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

function subject(random: () => number, name: string): Subject {
  const schema = "public";
  const grant = {
    schema,
    name,
    signature: null,
    grantee: "r",
    privilege: pick(random, ["A", "B"]),
  };
  return pick<Subject>(random, [
    { kind: "function", schema, name, signature: "", parent: null },
    { kind: "table", schema, name, signature: null, parent: null },
    { kind: "column", schema, name: "c", signature: null, parent: `public.${name}` },
    { kind: "policy", schema, name: "p", signature: null, parent: `public.${name}` },
    grantSubject({ ...grant, on: "table" }),
    grantSubject({ ...grant, on: "function", signature: "" }),
    defaultPrivilegeSubject({ ...grant, role: "o", object_type: "table" }),
  ]);
}

// Few names, so that several findings often fall on one item.
function finding(random: () => number): Finding {
  const name = `f${Math.floor(random() * 20)}`;
  return dbFinding(name, {
    subject: subject(random, name),
    area: pick(random, ["database", "rest"]),
    severity: pick(random, TIE_SEVERITIES),
    confidence: pick(random, CONFIDENCES),
    tie_kind: pick(random, TIE_KINDS),
  });
}

function generate(seed: number): { random: () => number; findings: Finding[] } {
  const random = seededRandom(seed);
  const length = Math.floor(random() * 80);
  return { random, findings: Array.from({ length }, () => finding(random)) };
}

/** What may only grow with the ties: per area the band and, per column, items and redesign items. */
function measures(score: Score): number[] {
  return score.areas.flatMap((entry) => [
    BANDS.indexOf(entry.band ?? "none"),
    ...(entry.ties ?? []).flatMap(({ severities }) => [
      severities["needs-redesign"] + severities["needs-replacement"],
      severities["needs-redesign"],
    ]),
  ]);
}

function expectNothingLower(before: Score, after: Score): void {
  const now = measures(after);
  expect(now).toHaveLength(FEATURE_AREAS.length * (1 + CONFIDENCES.length * 2));
  measures(before).forEach((value, index) => {
    expect(now[index]).toBeGreaterThanOrEqual(value);
  });
}

describe("properties of the score", () => {
  test.each(SEEDS)("adding a tie lowers no count and no band (seed %i)", (seed) => {
    const { random, findings } = generate(seed);
    expectNothingLower(scoreOf(findings), scoreOf([...findings, finding(random)]));
  });

  test.each(SEEDS)("adding a portable control changes nothing (seed %i)", (seed) => {
    const { random, findings } = generate(seed);
    const control = { ...finding(random), severity: "portable" as const, tie_kind: null };
    expect(scoreOf([...findings, control])).toEqual(scoreOf(findings));
  });

  test.each(SEEDS)("raising a severity lowers nothing (seed %i)", (seed) => {
    const { random, findings } = generate(seed);
    const raised = findings.map((one) =>
      random() < 0.3 ? { ...one, severity: "needs-redesign" as const } : one,
    );
    expectNothingLower(scoreOf(findings), scoreOf(raised));
  });

  test.each(SEEDS)("no share has more tied members than members (seed %i)", (seed) => {
    const { random, findings } = generate(seed);
    const snapshot = emptySnapshot();
    for (let i = 0; i < 20; i++) {
      const name = `f${i}`;
      if (random() < 0.3) snapshot.relations.push(relation("public", name));
      if (random() < 0.3) snapshot.routines.push(routine("public", name, null));
      if (random() < 0.3) snapshot.policies.push(policy("public", name, "p", null));
    }
    const scope = { exposedSchemas: ["public"], managedSchemas: [], toolingSchemas: [] };
    const facts = extractFacts(snapshot, scope);
    const shares = computeShares(loadScoreDefinition(), facts, findings, [], []);
    for (const share of Object.values(shares)) {
      if (share === null) continue;
      expect(share.total).toBeGreaterThan(0);
      expect(share.tied).toBeLessThanOrEqual(share.total);
    }
  });
});
