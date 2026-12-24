import { expect, test } from "vitest";
import { auditCorpus } from "./budget-run.ts";

const FILES = 1000;
// About 940 nodes a file: under 290 bytes of heap for each, with all else the run holds. The scan
// needs about 200 MiB; keeping the tracker's values in a map for each node needs about 300.
const HEAP_MIB = 260;

test("a scan of a large project is complete within its heap bound", { timeout: 180_000 }, () => {
  const run = auditCorpus(FILES, [`--max-old-space-size=${HEAP_MIB}`]);
  expect(run).toMatchObject({ status: 0, parsed: FILES + 1, gaps: 0 });
  expect(run.findings).toBeGreaterThan(FILES);
});
