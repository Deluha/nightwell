// Writes docs/api-report.d.ts from src/index.ts. A change to the report is an API change.
import { writeFileSync } from "node:fs";
import { buildApiReport, REPORT_PATH } from "../lib/api-report.ts";

writeFileSync(REPORT_PATH, await buildApiReport(process.cwd()));
