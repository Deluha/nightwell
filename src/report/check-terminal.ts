// The terminal form of `check`. Everything a scan or a baseline holds is encoded (R10).
import type { CheckDocument, FindingRef } from "../model/baseline.ts";
import { INPUTS, NOT_COMPARED_REASONS, type NotComparedReason } from "../model/enumerations.ts";
import { subjectDisplay, type Finding } from "../model/finding.ts";
import type { RenderOptions } from "../model/report.ts";
import { paint } from "./ansi.ts";
import { encodeForTerminal as encode } from "./encode.ts";
import { SEVERITY_COLUMN, STATEMENTS } from "./wording.ts";

const SHOWN = 20;

const REASONS: Record<NotComparedReason, string> = {
  "input-not-scanned": "the input was not scanned in this run",
  "input-incomplete": "the input was scanned incompletely in this run",
  "input-not-in-baseline": "the baseline does not cover the input",
  "rule-off": "the rule is switched off",
  stale: "stale: the rule left the pack without a replacement",
};

const PREVIOUSLY_UNCOVERED = "the previous baseline did not cover the input";
const TO_PASS =
  "To pass: remove the tie, suppress it with a reason, or accept it with --update-baseline.";
const TO_PASS_TRUSTED =
  "To pass: remove the tie, or make the change and update the baseline on the trusted branch.";

const place = (finding: Finding): string => {
  const { location } = finding;
  return location.input === "code" ? ` (${location.file}:${location.line})` : "";
};

export function renderCheckTerminal(
  check: CheckDocument,
  { color = false, verbose = false }: RenderOptions = {},
): string {
  const experimental = new Set(check.experimental_rules);
  const mark = (rule: string): string =>
    experimental.has(rule) ? " (experimental, never fails)" : "";
  const out: string[] = [];
  const section = (title: string, rows: readonly string[]): void => {
    if (rows.length === 0) return;
    const shown = verbose ? rows : rows.slice(0, SHOWN);
    out.push("", `${title} (${rows.length})`, ...shown);
    if (shown.length < rows.length) {
      out.push(`  and ${rows.length - shown.length} more; use --verbose to list them`);
    }
  };
  const found = (findings: readonly Finding[]): string[] =>
    findings.map((one) => {
      const subject = encode(`${subjectDisplay(one.subject)}${place(one)}`);
      const severity = SEVERITY_COLUMN[one.severity].padEnd(11);
      return `  ${severity}  ${encode(one.rule_id)}  ${one.id}  ${subject}${mark(one.rule_id)}`;
    });
  const named = (refs: readonly FindingRef[]): string[] =>
    refs.map((one) => `  ${encode(one.rule_id)}  ${one.id}${mark(one.rule_id)}`);
  const tie = (finding: Finding): boolean => finding.severity !== "portable";

  const updated = check.result === "updated";
  if (updated) {
    out.push(
      check.baseline === null
        ? "There was no baseline; what the scan found is recorded in a new one."
        : "Changes against the previous baseline",
    );
  } else {
    const style = check.result === "pass" ? "green" : "red";
    const result = paint(check.result === "pass" ? "PASS" : "FAIL", style, color);
    out.push(`nightwell check: ${result} (fails on ${check.fail_on} and above)`);
  }
  if (check.trusted_commit !== null) {
    out.push(`Configuration and baseline are those of the commit ${check.trusted_commit}.`);
  }
  if (check.baseline !== null && check.baseline.tool_version !== check.tool.version) {
    out.push(
      `The versions differ: the baseline was written by ${encode(check.baseline.tool_version)}, this run is ${encode(check.tool.version)}.`,
    );
  }
  for (const input of INPUTS) {
    const { baseline, current } = check.inputs[input];
    if (check.baseline === null) {
      out.push(`${input}: ${current} now`);
      continue;
    }
    out.push(`${input}: ${current} now, ${baseline} in the baseline`);
    if (baseline !== "not-scanned" || current === "not-scanned") continue;
    if (updated) {
      out.push(
        `The previous baseline did not cover the ${input} input; the baseline covers it from now on.`,
      );
    } else if (input === "database") {
      // The files are scanned by every check: there was nothing of them, so their ties are new.
      out.push(
        `WARNING: the baseline does not cover the ${input} input, so nothing of it is compared.`,
        "Update the baseline with --update-baseline.",
      );
    }
  }

  const { baseline: recorded, current: listed } = check.skipped_listed;
  if (!listed) {
    out.push("Skipped files are not listed: git cannot list the tracked files of this directory.");
  } else if (!recorded && check.baseline !== null) {
    out.push("The baseline records no list of skipped files, so it counts as empty.");
  }

  section(
    "The head differs from the trusted ref in what decides the gate",
    check.gate_changed.map(
      ({ change, detail }) => `  ${change}${detail === null ? "" : `  ${encode(detail)}`}`,
    ),
  );
  section(
    "Newly skipped files, which the baseline does not record",
    check.newly_skipped.map(
      ({ path, reason, commit }) =>
        `  ${reason}  ${encode(path)}${commit === undefined ? "" : `  ${encode(commit)}`}`,
    ),
  );
  section("New ties", found(check.new.filter(tie)));
  section("New portable findings, which are no ties", found(check.new.filter((one) => !tie(one))));
  section("Ties whose severity rose to the threshold", found(check.raised));
  const packFails = check.failing.includes("pack-changed");
  section(
    packFails
      ? "Changed by a rule pack the trusted ref does not have, failing"
      : "Changed by the rule pack, not failing",
    found(check.pack_changed),
  );
  if (!updated && check.pack_changed.length > 0) {
    out.push(
      packFails
        ? "Update the baseline on the trusted branch."
        : "Review these and update the baseline with --update-baseline.",
    );
  }
  section("Resolved", named(check.resolved));
  for (const reason of NOT_COMPARED_REASONS) {
    const rows = check.not_compared.filter((one) => one.reason === reason);
    const why =
      updated && reason === "input-not-in-baseline" ? PREVIOUSLY_UNCOVERED : REASONS[reason];
    section(`Not compared, ${why}`, named(rows));
  }
  if (verbose) section("Suppressed and not in the baseline", named(check.suppressed));
  section(
    "Stale suppressions, matching no finding",
    check.stale_suppressions.map((name) => `  ${encode(name)}`),
  );
  const every = [
    ...check.new,
    ...check.raised,
    ...check.pack_changed,
    ...check.unchanged,
    ...check.suppressed,
  ];
  if (check.result === "fail") {
    out.push("", check.trusted_commit === null ? TO_PASS : TO_PASS_TRUSTED);
  }
  out.push(
    "",
    `Unchanged: ${check.unchanged.length}. Suppressed and not in the baseline: ${check.suppressed.length}.`,
    `Findings of experimental rules, which never fail: ${every.filter((one) => experimental.has(one.rule_id)).length}.`,
    `Rule pack: ${encode(check.pack.version)}`,
    "",
    ...STATEMENTS,
  );
  return `${out.join("\n")}\n`;
}
