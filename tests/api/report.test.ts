import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { buildApiReport, REPORT_PATH } from "../../scripts/lib/api-report.ts";

test("the committed API report matches the exports of src/index.ts", async () => {
  const fresh = await buildApiReport(process.cwd());
  const committed = readFileSync(REPORT_PATH, "utf8");
  expect(
    fresh === committed,
    `${REPORT_PATH} is out of date; review the change as an API change, then run 'npm run api-report'`,
  ).toBe(true);
}, 60_000);
