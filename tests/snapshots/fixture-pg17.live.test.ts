// Live: needs the started fixture on PostgreSQL 17 and NIGHTWELL_LIVE=1; skipped on any other
// major. A fresh collection of the running fixture equals the committed primary snapshot, and its
// findings have the same ids: the committed file came from an earlier boot, so this is the check
// that boots agree. The fixture is not reset here.
import { describe, test } from "vitest";
import { expectFreshEqualsCommitted } from "./fresh-collection.ts";
import { SNAPSHOT_VARIANTS } from "./paths.ts";
import { liveOnMajor } from "./running-major.ts";

describe.skipIf(!(await liveOnMajor(SNAPSHOT_VARIANTS[17].major)))("the primary snapshot", () => {
  test("a fresh collection is identical to the committed one", { timeout: 120_000 }, async () => {
    await expectFreshEqualsCommitted(SNAPSHOT_VARIANTS[17]);
  });
});
