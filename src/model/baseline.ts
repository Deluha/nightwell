// The gate baseline, `nightwell.baseline.json`, and the result of comparing a scan with it.
import type {
  AreaScoreStatus,
  CheckResult,
  CoverageStatus,
  ExposedSchemaSource,
  FailingClass,
  GateChangeKind,
  Input,
  NotComparedReason,
  Severity,
  SkipReason,
  SuppressionSource,
} from "./enumerations.ts";
import type { Finding } from "./finding.ts";

export const BASELINE_FILE_NAME = "nightwell.baseline.json";
export const MAX_SKIPPED_FILES = 10_000;

/** A tracked file the code scan takes and did not read; the path is relative to the scanned directory. */
export interface SkippedFile {
  path: string;
  reason: SkipReason;
  /** The commit a submodule is at; present for that reason alone. */
  commit?: string;
}

export interface GateChange {
  change: GateChangeKind;
  /** What of it: a path, a rule, a suppression or a finding. */
  detail: string | null;
}

/**
 * A recorded finding: its id and no text of its subject, because the file is committed and may be
 * public (R9).
 */
export interface BaselineFinding {
  id: string;
  rule_id: string;
  input: Input;
  severity: Severity;
  /** Absent for a finding that was not suppressed, or whose suppression had expired. */
  suppressed?: SuppressionSource;
  /** Present for a finding of an experimental rule. */
  experimental?: true;
  /** The digest its rule had when the entry was last found, where a retained entry's differs. */
  rule_digest?: string;
}

export interface BaselineInput {
  status: AreaScoreStatus;
  /**
   * The queries that were not complete, without their reasons. `count` is how many gaps of the query
   * and status the scan told; a database gap has none.
   */
  gaps: { query: string; status: CoverageStatus; count?: number }[];
}

/** Holds no timestamp and no path of the machine, so equal scans give equal bytes. */
export interface Baseline {
  schema_version: 1;
  tool: { name: "nightwell"; version: string };
  pack: {
    version: string;
    digest: string;
    external: { name: string; version: string; digest: string }[];
    /** For each rule, the digest of what decides whether, and at which severity, it fires. */
    rules: { id: string; digest: string }[];
  };
  inputs: Record<Input, BaselineInput>;
  exposed_schemas: { values: string[]; source: ExposedSchemaSource } | null;
  findings: BaselineFinding[];
  /** Null when the files git tracks could not be listed. */
  skipped: SkippedFile[] | null;
}

export interface FindingRef {
  id: string;
  rule_id: string;
}

/** What `check` found: each finding of the scan, and each entry it does not answer, in one list. */
export interface CheckDocument {
  schema_version: 1;
  tool: { name: "nightwell"; version: string };
  result: CheckResult;
  /** The least severity that fails. */
  fail_on: Severity;
  /** The classes that made the result `fail`. */
  failing: FailingClass[];
  /** Null when `--update-baseline` found none to compare with. */
  baseline: { tool_version: string; pack_version: string; pack_digest: string } | null;
  pack: { version: string; digest: string };
  inputs: Record<Input, { baseline: AreaScoreStatus; current: AreaScoreStatus }>;
  new: Finding[];
  raised: Finding[];
  pack_changed: Finding[];
  unchanged: FindingRef[];
  suppressed: FindingRef[];
  resolved: FindingRef[];
  not_compared: (FindingRef & { reason: NotComparedReason })[];
  /** The experimental rules among those named above; their findings never fail. */
  experimental_rules: string[];
  /** The commit `--trusted-ref` named, or null without that flag. */
  trusted_commit: string | null;
  /** The differences from that commit; empty without the flag. */
  gate_changed: GateChange[];
  /** The skipped files the baseline does not record. */
  newly_skipped: SkippedFile[];
  /** Whether each side has a list of skipped files; one that has none counts as empty. */
  skipped_listed: { baseline: boolean; current: boolean };
  /** The suppressions of the configuration file that match no finding. */
  stale_suppressions: string[];
}

/** What the schema cannot say: each rule and each finding is recorded once. */
export function baselineProblems(baseline: Baseline): string[] {
  const problems: string[] = [];
  const once = (entries: readonly { id: string }[], pointer: string): void => {
    const seen = new Set<string>();
    entries.forEach(({ id }, i) => {
      if (seen.has(id)) problems.push(`${pointer}/${i}/id: is recorded twice`);
      seen.add(id);
    });
  };
  once(baseline.pack.rules, "/pack/rules");
  once(baseline.findings, "/findings");
  if ((baseline.skipped?.length ?? 0) > MAX_SKIPPED_FILES) {
    problems.push(`/skipped: holds more than ${MAX_SKIPPED_FILES} files`);
  }
  return problems;
}
