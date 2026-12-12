import { readFileSync } from "node:fs";
import { analyze, loadRulePack, parseSnapshot, type AuditReport } from "../../src/index.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";

let cached: AuditReport | undefined;

/**
 * The report of the committed primary snapshot, labelled; a fresh deep copy on every call. The
 * analysis runs once per test file: repeated, it took several tests past the timeout on slow runners.
 */
export function primaryReport(): AuditReport {
  cached ??= {
    ...analyze(parseSnapshot(readFileSync(SNAPSHOT_PATH, "utf8")), loadRulePack()),
    label: "local",
  };
  return structuredClone(cached);
}
