// Live: needs the started fixture on PostgreSQL 17 and NIGHTWELL_LIVE=1. A fresh collection of the
// running fixture equals the committed primary snapshot, and its findings have the same ids: the
// committed file came from an earlier boot, so this is the check that boots agree. The fixture is not
// reset here.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compareSnapshots } from "../../src/collect/snapshot.ts";
import { analyze, collectSnapshot, loadRulePack, parseSnapshot } from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { SNAPSHOT_COMMAND, SNAPSHOT_PATH } from "./paths.ts";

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

describe.skipIf(process.env["NIGHTWELL_LIVE"] !== "1")("the primary snapshot", () => {
  test("a fresh collection is identical to the committed one", { timeout: 120_000 }, async () => {
    const committed = parseSnapshot(readFileSync(SNAPSHOT_PATH, "utf8"));
    const fresh = await collectSnapshot({ connectionString: FIXTURE_DATABASE_URL });

    const same = compareSnapshots(fresh, committed);
    expect(
      same,
      `${SNAPSHOT_PATH} differs from a fresh collection:\n${summarise(fresh, committed)}\nIf the change is intended, regenerate it with: ${SNAPSHOT_COMMAND}`,
    ).toBe(true);

    const pack = loadRulePack();
    const ids = (snapshot: CatalogSnapshot): string[] =>
      analyze(snapshot, pack)
        .findings.map((finding) => finding.id)
        .sort();
    expect(ids(fresh)).toEqual(ids(committed));
  });
});
