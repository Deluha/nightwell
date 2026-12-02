import { describe, expect, test } from "vitest";
import { extractFacts } from "../../src/engine/facts.ts";
import { subjectKey } from "../../src/model/finding.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { seededRandom } from "../collect/random.ts";
import { emptySnapshot, policy, relation, routine } from "./build.ts";

const options = { exposedSchemas: ["public"], managedSchemas: ["auth"] };
const WORDS = [
  "auth",
  "public",
  "app",
  "uid",
  "role",
  "K:select",
  "K:new",
  "(",
  ")",
  ".",
  ".",
  "(",
  "S:request.jwt.claims",
  "current_setting",
  "R:1-7",
  "N:1",
  "=",
  "::",
  "x~",
  "K:execute",
];

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

function text(random: () => number): string {
  const length = 1 + Math.floor(random() * 12);
  return Array.from({ length }, () => pick(random, WORDS)).join(" ");
}

function generate(seed: number, count: number): CatalogSnapshot {
  const random = seededRandom(seed);
  const schemas = ["public", "auth", "app"];
  const snapshot = emptySnapshot();
  for (let i = 0; i < count; i++) {
    const schema = pick(random, schemas);
    snapshot.routines.push(
      routine(schema, `f${i}`, text(random), {
        signature: `a${i}`,
        search_path: random() < 0.5 ? ["public", "app"] : null,
      }),
    );
    snapshot.policies.push(policy(schema, `t${i % 3}`, `p${i}`, text(random)));
    snapshot.relations.push(
      relation(schema, `t${i}`, {
        kind: "view",
        definition: { tokens: routine("x", "y", text(random)).body?.tokens ?? [] },
      }),
    );
  }
  return snapshot;
}

describe("properties", () => {
  test.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "extraction is deterministic and order free (seed %i)",
    (seed) => {
      const snapshot = generate(seed, 25);
      const first = extractFacts(snapshot, options);
      expect(extractFacts(structuredClone(snapshot), options)).toEqual(first);
      const reversed = {
        ...snapshot,
        routines: [...snapshot.routines].reverse(),
        policies: [...snapshot.policies].reverse(),
        relations: [...snapshot.relations].reverse(),
      };
      expect(extractFacts(reversed, options)).toEqual(first);
    },
  );

  test.each([11, 12, 13, 14, 15, 16])(
    "adding a subject removes no fact of the others (seed %i)",
    (seed) => {
      const small = generate(seed, 15);
      const large = structuredClone(small);
      const random = seededRandom(seed + 1000);
      large.routines.push(routine("public", "extra", text(random), { signature: "z" }));
      large.policies.push(policy("public", "extra_t", "extra_p", text(random)));
      const before = extractFacts(small, options);
      const after = new Map(
        extractFacts(large, options).subjects.map((entry) => [subjectKey(entry.subject), entry]),
      );
      expect(after.size).toBe(before.subjects.length + 2);
      for (const entry of before.subjects) {
        expect(after.get(subjectKey(entry.subject))).toEqual(entry);
      }
      expect(extractFacts(large, options).database).toEqual(before.database);
    },
  );
});
