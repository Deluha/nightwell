import { readFileSync } from "node:fs";
import { analyze, loadRulePack, parseSnapshot, type AuditReport } from "../../src/index.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";

/** The report of the committed primary snapshot, labelled; a fresh copy on every call. */
export function primaryReport(): AuditReport {
  const snapshot = parseSnapshot(readFileSync(SNAPSHOT_PATH, "utf8"));
  return { ...analyze(snapshot, loadRulePack()), label: "local" };
}
