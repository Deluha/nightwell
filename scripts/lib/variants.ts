// The findings of the pack over each committed snapshot variant and over the fixture's code: the one
// builder of the checkers' input.
import { readFileSync } from "node:fs";
import { scanProject } from "../../src/codescan/scan.ts";
import { analyze } from "../../src/engine/analyze.ts";
import { joinCode, literalPatterns } from "../../src/engine/code.ts";
import { loadCodePack } from "../../src/engine/pack.ts";
import { mayBeShown } from "../../src/engine/shown.ts";
import { parseSnapshot } from "../../src/model/parse.ts";
import type { CodeLocation, Finding, ProjectConfigLocation } from "../../src/model/finding.ts";
import type { RulePack } from "../../src/model/rule.ts";
import type { CoverageEntry } from "../../src/model/snapshot.ts";
import { PRIMARY_MAJOR, SNAPSHOT_VARIANTS } from "../../tests/snapshots/paths.ts";

/** The directory the code scan reads; the manifest names its files from the repository root. */
export const FIXTURE_DIR = "fixture";

export interface SnapshotFindings {
  major: number;
  file: string;
  findings: Finding[];
}

/** The findings of the pack over each committed snapshot variant: the one builder of `RulesInput.variants`. */
export function loadVariants(pack: RulePack): SnapshotFindings[] {
  return Object.values(SNAPSHOT_VARIANTS).map((variant) => ({
    major: variant.major,
    file: variant.snapshot,
    findings: analyze(parseSnapshot(readFileSync(variant.snapshot, "utf8")), pack).findings,
  }));
}

export type CodeFinding = Finding & { location: CodeLocation | ProjectConfigLocation };

/** One offline scan of the fixture: the code findings, with paths relative to it, and the scan's gaps. */
export interface CodeFindings {
  findings: CodeFinding[];
  gaps: CoverageEntry[];
}

/** The fixture's code joined to the primary snapshot's report, as a run over the project does. */
export async function loadCodeFindings(pack: RulePack): Promise<CodeFindings> {
  const primary = SNAPSHOT_VARIANTS[PRIMARY_MAJOR];
  const snapshot = parseSnapshot(readFileSync(primary.snapshot, "utf8"));
  const report = analyze(snapshot, pack);
  const { code } = loadCodePack();
  const patterns = literalPatterns(pack);
  const scan = await scanProject({ root: FIXTURE_DIR, pack: code, patterns, ignore: [] });
  const joined = await joinCode(report, pack, scan, {
    inline: true,
    refuses: (reason) => !mayBeShown(reason, code.key_shapes),
    database: { snapshot, pack: code },
  });
  return {
    findings: joined.report.findings.filter(
      (finding): finding is CodeFinding => finding.location.input !== "database",
    ),
    gaps: [...scan.coverage, ...scan.projectConfig.coverage],
  };
}
