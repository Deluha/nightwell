// The findings of the pack over each committed snapshot variant: the one builder of the checkers' input.
import { readFileSync } from "node:fs";
import { analyze } from "../../src/engine/analyze.ts";
import { parseSnapshot } from "../../src/model/parse.ts";
import type { Finding } from "../../src/model/finding.ts";
import type { RulePack } from "../../src/model/rule.ts";
import { SNAPSHOT_VARIANTS } from "../../tests/snapshots/paths.ts";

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
