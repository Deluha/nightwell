// The live snapshot tests' one check: a fresh collection of the running fixture equals a committed
// snapshot and has the same finding ids. Shared by the test of each variant.
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { compareSnapshots } from "../../src/collect/snapshot.ts";
import { analyze, collectSnapshot, loadRulePack, parseSnapshot } from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import type { SnapshotVariant } from "./paths.ts";

/** Which parts of two snapshots differ, with counts; never the contents (R9). */
function summarise(fresh: CatalogSnapshot, committed: CatalogSnapshot): string {
  const lines: string[] = [];
  for (const key of Object.keys({ ...fresh, ...committed }) as (keyof CatalogSnapshot)[]) {
    const a: unknown = fresh[key];
    const b: unknown = committed[key];
    if (key === "header") continue;
    if (canonicalJson(a) === canonicalJson(b)) continue;
    if (Array.isArray(a) && Array.isArray(b)) {
      const had = new Set(b.map((item) => canonicalJson(item)));
      const now = new Set(a.map((item) => canonicalJson(item)));
      const added = [...now].filter((item) => !had.has(item)).length;
      const removed = [...had].filter((item) => !now.has(item)).length;
      lines.push(
        `${key}: fresh ${String(a.length)}, committed ${String(b.length)}, ${String(added)} only in fresh, ${String(removed)} only in committed`,
      );
    } else {
      lines.push(`${key}: differs`);
    }
  }
  if (fresh.header.server_version_num !== committed.header.server_version_num) {
    lines.push("header.server_version_num differs");
  }
  if (fresh.header.tool_version !== committed.header.tool_version) {
    lines.push("header.tool_version differs");
  }
  return lines.join("\n");
}

/** Collects the running fixture and compares it with the variant's committed snapshot. */
export async function expectFreshEqualsCommitted(variant: SnapshotVariant): Promise<void> {
  const committed = parseSnapshot(readFileSync(variant.snapshot, "utf8"));
  const fresh = await collectSnapshot({ connectionString: FIXTURE_DATABASE_URL });

  const same = compareSnapshots(fresh, committed);
  expect(
    same,
    `${variant.snapshot} differs from a fresh collection:\n${summarise(fresh, committed)}\nIf the change is intended, regenerate it with: ${variant.command}`,
  ).toBe(true);

  const pack = loadRulePack();
  const ids = (snapshot: CatalogSnapshot): string[] =>
    analyze(snapshot, pack)
      .findings.map((finding) => finding.id)
      .sort();
  expect(ids(fresh)).toEqual(ids(committed));
}
