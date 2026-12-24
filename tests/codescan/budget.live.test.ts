// The signed-off budget at its full size. It needs no database; it is opt-in because it is slow.
import { describe, expect, test } from "vitest";
import { auditCorpus } from "./budget-run.ts";

const FILES = 5000;

describe.skipIf(process.env["NIGHTWELL_LIVE"] !== "1")("the performance budget", () => {
  test("5,000 files take under 60 s and 1.5 GB", { timeout: 300_000 }, () => {
    const run = auditCorpus(FILES);
    expect(run).toMatchObject({ status: 0, parsed: FILES + 1, gaps: 0 });
    expect(run.findings).toBeGreaterThan(FILES);
    expect(run.seconds).toBeLessThan(60);
    expect(run.peakBytes).toBeGreaterThan(0);
    expect(run.peakBytes).toBeLessThan(1.5e9);
  });
});
