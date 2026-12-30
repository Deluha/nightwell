// Which findings each part of a report shows, and how they are grouped and named. Nothing here is
// encoded.
import { FEATURE_AREAS, type FeatureArea } from "../model/areas.ts";
import { subjectDisplay, type Finding } from "../model/finding.ts";
import { splitFindings, type AuditReport } from "../model/report.ts";
import { EXPIRED_MARKER } from "./wording.ts";

export interface Group {
  area: FeatureArea;
  ruleId: string;
  findings: Finding[];
}

export function groups(findings: readonly Finding[]): Group[] {
  const result: Group[] = [];
  for (const area of FEATURE_AREAS) {
    const inArea = findings.filter((finding) => finding.area === area);
    for (const ruleId of [...new Set(inArea.map((finding) => finding.rule_id))].sort()) {
      result.push({ area, ruleId, findings: inArea.filter((f) => f.rule_id === ruleId) });
    }
  }
  return result;
}

/** A call of the code is told apart from another of its shape by its place. */
export function placed({ subject, location }: Finding): string {
  return location.input === "code"
    ? `${subject.name} at ${location.file}:${location.line}:${location.column}`
    : subjectDisplay(subject);
}

/** The subject of a finding as a listing names it. */
export const marked = (finding: Finding): string =>
  `${placed(finding)}${finding.suppression?.expired === true ? EXPIRED_MARKER : ""}`;

/** What tells subjects of one rule apart at their end: the place of a call, the grantee of a grant. */
export function distinctEnd({ location }: Finding, subject: string): string {
  if (location.input === "code") return `${location.file}:${location.line}:${location.column}`;
  const at = subject.lastIndexOf(" to ");
  return at < 0 ? "" : subject.slice(at);
}

/** Matched by name and call shape alone, so listed apart and outside every total. */
const isPossibleCode = (finding: Finding): boolean =>
  finding.location.input === "code" && finding.confidence === "possible";

/**
 * The findings by the list that shows them. A suppression that has not expired takes its finding out
 * of the listings; the JSON report keeps it.
 */
export function selectFindings(report: AuditReport): {
  counted: Finding[];
  possible: Finding[];
  experimental: Finding[];
  suppressed: Finding[];
} {
  const { stable, experimental, suppressed } = splitFindings(report.findings, report.rules);
  return {
    counted: stable.filter((finding) => !isPossibleCode(finding)),
    possible: stable.filter(isPossibleCode),
    experimental,
    suppressed,
  };
}

/**
 * What a report can count. Without the database there are no counts to show unless a finding of the
 * project's files is there to count: `code-unmatched` read code that no rule matched, `nothing` read
 * neither.
 */
export function scanState(
  report: AuditReport,
): "database" | "code-only" | "code-unmatched" | "nothing" {
  if (report.inputs.database !== "not-provided") return "database";
  if (report.findings.length > 0) return "code-only";
  return report.code === null ? "nothing" : "code-unmatched";
}
