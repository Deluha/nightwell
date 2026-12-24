// Runs `audit` over a generated project in a process of its own, so that its memory is its own.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeCorpus } from "./corpus.ts";

const MAIN = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
// Reported by the process itself: in kilobytes on every system.
const PEAK =
  "data:text/javascript,process.on('exit',()=>console.error('peak',process.resourceUsage().maxRSS))";

interface Report {
  code: { files: { parsed: number } };
  coverage: unknown[];
  findings: unknown[];
}

export interface BudgetRun {
  status: number | null;
  parsed: number;
  gaps: number;
  findings: number;
  seconds: number;
  peakBytes: number;
}

export function auditCorpus(files: number, nodeFlags: readonly string[] = []): BudgetRun {
  const root = mkdtempSync(join(tmpdir(), "nightwell-budget-"));
  try {
    writeCorpus(root, files);
    const started = performance.now();
    const run = spawnSync(
      process.execPath,
      [...nodeFlags, "--import", PEAK, MAIN, "audit", "--format", "json"],
      { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    );
    const seconds = (performance.now() - started) / 1000;
    const report = run.status === 0 ? (JSON.parse(run.stdout) as Report) : null;
    return {
      status: run.status,
      parsed: report?.code.files.parsed ?? 0,
      gaps: report?.coverage.length ?? 0,
      findings: report?.findings.length ?? 0,
      seconds,
      peakBytes: Number(/^peak (\d+)$/m.exec(run.stderr)?.[1] ?? 0) * 1024,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
