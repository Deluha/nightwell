import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { analyze } from "../../src/engine/analyze.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { keepFromPack, pseudonymize, type Keep } from "../../src/engine/pseudonymize.ts";
import { parseSnapshot } from "../../src/model/parse.ts";
import type { RulePack } from "../../src/model/rule.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { SNAPSHOT_VARIANTS } from "../snapshots/paths.ts";

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
/** Names the fixture's own SQL gives; none may survive a pseudonymized snapshot. */
const USER_NAMES = [
  "sign_share_link",
  "slugify",
  "cellar",
  "cellars",
  "bottles",
  "members",
  "grape_varieties",
  "tasting_notes",
  "cellar_exports",
  "cellar_archive",
  "restock_token",
  "restock_requests",
  "cellar-photos",
  "app_private",
  "cellar_from_topic",
  "cellar_partner_key",
];
/** Whether a name occurs as a whole word, so `members` is not found in `role-memberships`. */
const occursIn = (name: string, text: string): boolean =>
  new RegExp(`(?<![A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`).test(text);

let pack: RulePack;
let keep: Keep;
beforeAll(() => {
  pack = loadRulePack();
  keep = keepFromPack(pack);
});

const load = (major: 17 | 15): CatalogSnapshot =>
  parseSnapshot(readFileSync(SNAPSHOT_VARIANTS[major].snapshot, "utf8"));

/** What an analysis counts: the rule ids with their counts, the severity and category counts, the gaps. */
function summary(snapshot: CatalogSnapshot, rules: RulePack) {
  const report = analyze(snapshot, rules);
  const count = (values: string[]) =>
    Object.fromEntries(
      [...new Set(values)].sort().map((v) => [v, values.filter((x) => x === v).length]),
    );
  return {
    rules: count(report.findings.map((f) => f.rule_id)),
    severities: count(report.findings.map((f) => f.severity)),
    categories: count(report.findings.map((f) => f.category)),
    gaps: report.coverage,
    platform: report.platform,
  };
}

describe.each([17, 15] as const)("a pseudonymized PostgreSQL %i snapshot", (major) => {
  test("analyses to the same rules, counts and gaps as the original", () => {
    const original = load(major);
    const shared = pseudonymize(original, keep, KEY);
    expect(summary(shared, pack)).toEqual(summary(original, pack));
    expect(Object.keys(summary(original, pack).rules).length).toBeGreaterThan(10);
  });

  test("holds no name the fixture's SQL chose", () => {
    const text = JSON.stringify(pseudonymize(load(major), keep, KEY));
    expect(USER_NAMES.filter((name) => occursIn(name, text))).toEqual([]);
  });

  test("is deterministic for a key, differs for another, and parses", () => {
    const original = load(major);
    const first = JSON.stringify(pseudonymize(original, keep, KEY));
    expect(JSON.stringify(pseudonymize(original, keep, KEY))).toBe(first);
    expect(JSON.stringify(pseudonymize(original, keep, OTHER_KEY))).not.toBe(first);
    expect(() => parseSnapshot(first)).not.toThrow();
  });
});

describe("what stays", () => {
  test("a name the pack uses stays, a name a person chose does not", () => {
    const shared = pseudonymize(load(17), keep, KEY);
    expect(shared.roles.map((role) => role.name)).toEqual(
      expect.arrayContaining(["anon", "authenticated", "service_role"]),
    );
    expect(shared.schemas.map((schema) => schema.name)).toEqual(
      expect.arrayContaining(["auth", "public", "storage"]),
    );
    expect(shared.schemas.map((schema) => schema.name)).not.toContain("app_private");
    expect(shared.header.label).toBeNull();
  });

  test("a pseudonym is a prefix and 12 hex digits, one per name", () => {
    const shared = pseudonymize(load(17), keep, KEY);
    const names = shared.vault_secrets.map((secret) => secret.name);
    expect(names).toEqual([expect.stringMatching(/^p_[0-9a-f]{12}$/)]);
    expect(shared.buckets.map((b) => b.id)).toEqual(shared.buckets.map((b) => b.name));
  });

  test("keeping every name changes nothing but the order of lists and the label", () => {
    const original = load(17);
    const all: Keep = { ...keep, has: () => true };
    const same = pseudonymize(original, all, KEY);
    const sortedText = (s: CatalogSnapshot) => JSON.stringify(Object.keys(s).sort());
    expect(sortedText(same)).toBe(sortedText(original));
    expect(summary(same, pack)).toEqual(summary(original, pack));
    expect(same.relations.length).toBe(original.relations.length);
  });
});
