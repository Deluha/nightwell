// A scan against the gate baseline. Every finding of the report, and every entry it does not answer,
// is in exactly one class. Pure: nothing here reads or writes a file.
import type {
  Baseline,
  BaselineFinding,
  CheckDocument,
  FindingRef,
  GateChange,
  SkippedFile,
} from "../model/baseline.ts";
import { compareText, canonicalJson } from "../model/canonical.ts";
import {
  FAILING_CLASSES,
  INPUTS,
  SEVERITIES,
  type NotComparedReason,
  type Severity,
} from "../model/enumerations.ts";
import type { Finding } from "../model/finding.ts";
import type { AuditReport } from "../model/report.ts";
import type { RulePack } from "../model/rule.ts";
import {
  emptyBaseline,
  experimentalRules,
  inputOf,
  inputStatus,
  isSuppressed,
  ruleDigest,
} from "./baseline.ts";
import { answeredEntries, successorsOf } from "./replaced.ts";

/** Every tie: portable findings are none. */
export const DEFAULT_FAIL_ON: Severity = "needs-replacement";

export interface Compared {
  baseline: Baseline;
  report: AuditReport;
  pack: RulePack;
  failOn: Severity;
  /** The files the scan did not read; null or absent when they could not be listed. */
  skipped?: readonly SkippedFile[] | null;
  /** What `--trusted-ref` brings: with it the baseline is the ref's and more classes fail. */
  trusted?: Trusted | null;
}

export interface Trusted {
  commit: string;
  /** The differences of the head's files from the ref's. */
  changes: readonly GateChange[];
  /** Whether the ref already has the pack the rule comes from. */
  packHeld: (ruleId: string) => boolean;
}

/**
 * Whether the exposed schemas, taken from the head's own files or assumed, differ as sets from the
 * baseline's. A flag, the database's setting and the configuration are not the head's to choose.
 */
function exposureChanged(baseline: Baseline, report: Compared["report"]): boolean {
  const now = report.exposed_schemas;
  const before = baseline.exposed_schemas;
  if (now === null || before === null) return false;
  if (now.source !== "project-config" && now.source !== "assumed") return false;
  const set = (values: readonly string[]) => canonicalJson([...new Set(values)].sort(compareText));
  return set(now.values) !== set(before.values);
}

/**
 * The gaps the baseline does not record, or records fewer of: each may hide a tie. An input it does
 * not cover is not compared.
 */
function addedGaps(baseline: Baseline, report: Compared["report"]): GateChange[] {
  return INPUTS.filter((input) => baseline.inputs[input].status !== "not-scanned").flatMap(
    (input) => {
      const held = new Map(
        baseline.inputs[input].gaps.map((gap) => [`${gap.query} ${gap.status}`, gap.count ?? 0]),
      );
      return inputOf(report, input)
        .gaps.filter(
          ({ query, status, count = 0 }) => count > (held.get(`${query} ${status}`) ?? -1),
        )
        .map(({ query, status }) => ({
          change: "coverage-gap-added" as const,
          detail: `${input} ${query} ${status}`,
        }));
    },
  );
}

const reference = ({ id, rule_id }: FindingRef): FindingRef => ({ id, rule_id });

const byRuleThenId = (a: FindingRef, b: FindingRef): number =>
  compareText(a.rule_id, b.rule_id) || compareText(a.id, b.id);

export function compare({
  baseline,
  report,
  pack,
  failOn,
  skipped = null,
  trusted = null,
}: Compared): Omit<CheckDocument, "stale_suppressions"> {
  const atOrAbove = (severity: Severity): boolean =>
    SEVERITIES.indexOf(severity) >= SEVERITIES.indexOf(failOn);
  const digests = new Map(pack.rules.map((rule) => [rule.id, ruleDigest(rule)]));
  const recorded = new Map(baseline.pack.rules.map((rule) => [rule.id, rule.digest]));
  const off = new Set((report.config?.rules_off ?? []).map((entry) => entry.id));
  const answers = answeredEntries(pack, baseline.findings, report.findings);
  const successors = successorsOf(pack);
  const answered = new Set<string>();
  const experimental = experimentalRules(pack);
  const inline: GateChange[] = [];

  const fresh: Finding[] = [];
  const raised: Finding[] = [];
  const packChanged: Finding[] = [];
  const unchanged: FindingRef[] = [];
  const suppressed: FindingRef[] = [];
  const resolved: FindingRef[] = [];
  const notCompared: CheckDocument["not_compared"] = [];

  for (const finding of [...report.findings].sort(byRuleThenId)) {
    const { own, replaced } = answers(finding);
    const all = own === undefined ? replaced : [own, ...replaced];
    for (const entry of all) answered.add(entry.id);
    // A directive of the head is new unless the ref accepted the tie, unsuppressed or by one.
    if (
      trusted !== null &&
      isSuppressed(finding) &&
      finding.suppression?.by === "inline" &&
      !experimental.has(finding.rule_id) &&
      !(own === undefined ? replaced : [own]).some((entry) => entry.suppressed !== "config")
    ) {
      inline.push({
        change: "inline-suppression-added",
        detail: `${finding.rule_id} ${finding.id}`,
      });
    }
    const current = digests.get(finding.rule_id);
    const changed = recorded.get(finding.rule_id) !== current;
    // Its own entry decides, where it has one; else every entry it answers.
    const deciding = (own === undefined ? replaced : [own]).filter(
      (entry) => entry.suppressed === undefined,
    );
    if (all.length > 0) {
      if (isSuppressed(finding)) unchanged.push(reference(finding));
      // A suppression that ended; the pack's doing as well where only a replaced rule's id is
      // recorded and the rule detects otherwise.
      else if (deciding.length === 0) {
        (own === undefined && changed ? packChanged : fresh).push(finding);
      } else if (atOrAbove(finding.severity) && !deciding.some((e) => atOrAbove(e.severity))) {
        // What the rule was when each entry was last found.
        const otherwise = deciding.some(
          (entry) => (entry.rule_digest ?? recorded.get(entry.rule_id)) !== current,
        );
        (otherwise ? packChanged : raised).push(finding);
      } else unchanged.push(reference(finding));
    } else if (isSuppressed(finding)) {
      suppressed.push(reference(finding));
    } else if (
      // `check` always scans the files, so a baseline without them found nothing there.
      finding.location.input === "database" &&
      baseline.inputs.database.status === "not-scanned"
    ) {
      notCompared.push({ ...reference(finding), reason: "input-not-in-baseline" });
    } else {
      (changed ? packChanged : fresh).push(finding);
    }
  }

  const gone = (entry: BaselineFinding): NotComparedReason | null => {
    const now = inputStatus(report, entry.input);
    if (now === "not-scanned") return "input-not-scanned";
    if (now === "incomplete") return "input-incomplete";
    if (baseline.inputs[entry.input].status === "not-scanned") return "input-not-in-baseline";
    const running = successors(entry.rule_id);
    // A rule that is switched off stays in the pack; so may a replacement.
    if (running.some((id) => off.has(id))) return "rule-off";
    return running.length === 0 ? "stale" : null;
  };
  for (const entry of [...baseline.findings].sort(byRuleThenId)) {
    if (answered.has(entry.id)) continue;
    const reason = gone(entry);
    if (reason === null) resolved.push(reference(entry));
    else notCompared.push({ ...reference(entry), reason });
  }

  const fails = (finding: Finding): boolean =>
    atOrAbove(finding.severity) && !experimental.has(finding.rule_id);
  const gateChanged =
    trusted === null ? [] : [...trusted.changes, ...inline, ...addedGaps(baseline, report)];
  if (
    trusted !== null &&
    exposureChanged(baseline, report) &&
    !gateChanged.some((one) => one.change === "exposed-schemas-changed")
  ) {
    gateChanged.push({ change: "exposed-schemas-changed", detail: null });
  }
  // A submodule is accepted at its commit: at another, its content is another.
  const accepted = new Map(baseline.skipped?.map((file) => [file.path, file.commit]));
  const newlySkipped = (skipped ?? []).filter(
    (file) => !accepted.has(file.path) || accepted.get(file.path) !== file.commit,
  );
  const failed = {
    new: fresh.some(fails),
    // A scan's severity is its rule's, which the rule digest covers, so only a baseline edited by
    // hand gives this class today; it is kept as a safeguard.
    raised: raised.some(fails),
    "pack-changed":
      trusted !== null &&
      packChanged.some((finding) => fails(finding) && !trusted.packHeld(finding.rule_id)),
    "gate-changed": gateChanged.length > 0,
    "newly-skipped": trusted !== null && newlySkipped.length > 0,
  };
  const failing = FAILING_CLASSES.filter((name) => failed[name]);
  const named = [
    ...[fresh, raised, packChanged, unchanged, suppressed, resolved, notCompared].flat(),
  ].map((one) => one.rule_id);

  return {
    schema_version: 1,
    tool: { name: "nightwell", version: report.tool.version },
    result: failing.length === 0 ? "pass" : "fail",
    fail_on: failOn,
    failing,
    baseline: {
      tool_version: baseline.tool.version,
      pack_version: baseline.pack.version,
      pack_digest: baseline.pack.digest,
    },
    pack: { version: report.pack.version, digest: report.pack.digest },
    inputs: Object.fromEntries(
      INPUTS.map((input) => [
        input,
        { baseline: baseline.inputs[input].status, current: inputStatus(report, input) },
      ]),
    ) as CheckDocument["inputs"],
    new: fresh,
    raised,
    pack_changed: packChanged,
    unchanged,
    suppressed,
    resolved,
    not_compared: notCompared,
    experimental_rules: [...new Set(named)].filter((id) => experimental.has(id)).sort(compareText),
    trusted_commit: trusted?.commit ?? null,
    gate_changed: gateChanged,
    newly_skipped: [...newlySkipped].sort((a, b) => compareText(a.path, b.path)),
    skipped_listed: { baseline: baseline.skipped !== null, current: skipped !== null },
  };
}

/**
 * The document of a run that writes the baseline: what changed against the one there was, and no
 * verdict. With none before, every finding is new and no input was in it.
 */
export function compareForUpdate({
  previous,
  ...scan
}: Omit<Compared, "baseline" | "trusted"> & { previous: Baseline | null }): Omit<
  CheckDocument,
  "stale_suppressions"
> {
  const baseline = previous ?? emptyBaseline(scan.report, scan.pack);
  const document = compare({ baseline, ...scan });
  const inputs = { ...document.inputs };
  if (previous === null) {
    for (const input of INPUTS) inputs[input] = { ...inputs[input], baseline: "not-scanned" };
  }
  return {
    ...document,
    result: "updated",
    failing: [],
    baseline: previous === null ? null : document.baseline,
    inputs,
  };
}
