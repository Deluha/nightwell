// The gate baseline made from a report. Pure: nothing here reads or writes a file.
import { createHash } from "node:crypto";
import type { Baseline, BaselineFinding, BaselineInput, SkippedFile } from "../model/baseline.ts";
import { canonicalJson, compareText } from "../model/canonical.ts";
import { INPUTS, type AreaScoreStatus, type Input } from "../model/enumerations.ts";
import type { Finding } from "../model/finding.ts";
import type { AuditReport } from "../model/report.ts";
import { ruleInput, type Rule, type RuleInput, type RulePack } from "../model/rule.ts";
import { answeredEntries } from "./replaced.ts";

const INPUT_OF: Readonly<Record<RuleInput, Input>> = {
  db: "database",
  code: "code",
  config: "project-config",
};

const CODE_QUERIES = "code-";
const CONFIG_QUERY = "project-config";

/** The input a coverage entry is a gap of. */
function inputOfQuery(query: string): Input {
  if (query === CONFIG_QUERY) return "project-config";
  return query.startsWith(CODE_QUERIES) ? "code" : "database";
}

/** A rule's detecting part: a change of its wording or sources leaves the digest as it is. */
export function ruleDigest({ severity, category, applies_when, match }: Rule): string {
  const detecting = { severity, category, match, ...(applies_when && { applies_when }) };
  return `sha256:${createHash("sha256").update(canonicalJson(detecting)).digest("hex")}`;
}

export function inputStatus(report: AuditReport, input: Input): AreaScoreStatus {
  const status = report.inputs[input];
  return status === "not-provided" ? "not-scanned" : status;
}

/** What a baseline records of one input of a report. */
export function inputOf(report: AuditReport, input: Input): BaselineInput {
  const gaps = new Map<string, BaselineInput["gaps"][number]>();
  for (const { query, status, rows } of report.coverage) {
    if (status === "complete" || inputOfQuery(query) !== input) continue;
    const key = `${query} ${status}`;
    // Outside the database a gap entry's rows are the gaps it stands for.
    const count = (gaps.get(key)?.count ?? 0) + rows;
    gaps.set(key, input === "database" ? { query, status } : { query, status, count });
  }
  return {
    status: inputStatus(report, input),
    gaps: [...gaps].sort(([a], [b]) => compareText(a, b)).map(([, gap]) => gap),
  };
}

export const experimentalRules = (pack: RulePack): Set<string> =>
  new Set(pack.rules.filter((rule) => rule.status === "experimental").map((rule) => rule.id));

export const isSuppressed = (finding: Finding): boolean => finding.suppression?.expired === false;

function recorded(finding: Finding, experimental: ReadonlySet<string>): BaselineFinding {
  const { id, rule_id, severity, location, suppression } = finding;
  return {
    id,
    rule_id,
    input: location.input,
    severity,
    ...(isSuppressed(finding)
      ? { suppressed: suppression?.by === "inline" ? ("inline" as const) : ("config" as const) }
      : {}),
    ...(experimental.has(rule_id) ? { experimental: true as const } : {}),
  };
}

const byId = (a: { id: string }, b: { id: string }): number => compareText(a.id, b.id);

/** The entries of `previous` that no finding of the report answers, in the inputs given. */
function unanswered(
  report: AuditReport,
  pack: RulePack,
  previous: Baseline,
  inputs: readonly Input[],
): BaselineFinding[] {
  const answers = answeredEntries(pack, previous.findings, report.findings);
  const answered = new Set<string>();
  for (const finding of report.findings) {
    const { own, replaced } = answers(finding);
    if (own !== undefined) answered.add(own.id);
    for (const entry of replaced) answered.add(entry.id);
  }
  return previous.findings.filter(
    (entry) => inputs.includes(entry.input) && !answered.has(entry.id),
  );
}

/**
 * The baseline of a report. An input that was not scanned now and that `previous` covers keeps its
 * entries, its state and the digests of its rules, so that it stays compared with what it was. An
 * input scanned incompletely keeps the entries this scan did not find: it cannot tell they are gone.
 */
export function makeBaseline(
  report: AuditReport,
  pack: RulePack,
  previous: Baseline | null,
  skipped: readonly SkippedFile[] | null = null,
): { baseline: Baseline; kept: Input[]; retained: { input: Input; count: number }[] } {
  const kept = INPUTS.filter(
    (input) =>
      previous !== null &&
      inputStatus(report, input) === "not-scanned" &&
      previous.inputs[input].status !== "not-scanned",
  );
  const isKept = (ruleId: string): boolean => kept.includes(INPUT_OF[ruleInput(ruleId)]);
  const inputs = Object.fromEntries(
    INPUTS.map((input) => [
      input,
      previous !== null && kept.includes(input) ? previous.inputs[input] : inputOf(report, input),
    ]),
  ) as Record<Input, BaselineInput>;
  const experimental = experimentalRules(pack);
  const exposed = report.exposed_schemas;
  const incomplete = INPUTS.filter((input) => inputStatus(report, input) === "incomplete");
  const unfound = previous === null ? [] : unanswered(report, pack, previous, incomplete);
  const retained = incomplete
    .map((input) => ({ input, count: unfound.filter((entry) => entry.input === input).length }))
    .filter(({ count }) => count > 0);
  const rules = [
    ...pack.rules
      .filter((rule) => !isKept(rule.id))
      .map((rule) => ({ id: rule.id, digest: ruleDigest(rule) })),
    ...(previous?.pack.rules.filter((rule) => isKept(rule.id)) ?? []),
  ];
  const before = new Map(previous?.pack.rules.map((rule) => [rule.id, rule.digest]));
  const now = new Map(rules.map((rule) => [rule.id, rule.digest]));
  /** A retained entry goes on saying what its rule was when it was last found. */
  const dated = ({ rule_digest, ...entry }: BaselineFinding): BaselineFinding => {
    const digest = rule_digest ?? before.get(entry.rule_id);
    return digest === undefined || digest === now.get(entry.rule_id)
      ? entry
      : { ...entry, rule_digest: digest };
  };
  const findings = [
    ...report.findings
      .filter((finding) => !kept.includes(finding.location.input))
      .map((finding) => recorded(finding, experimental)),
    ...(previous?.findings.filter((entry) => kept.includes(entry.input)) ?? []),
    ...unfound.map(dated),
  ];
  return {
    baseline: {
      schema_version: 1,
      tool: { name: "nightwell", version: report.tool.version },
      pack: {
        version: report.pack.version,
        digest: report.pack.digest,
        external: report.pack.external.map(({ name, version, digest }) => ({
          name,
          version,
          digest,
        })),
        rules: rules.sort(byId),
      },
      inputs,
      exposed_schemas:
        previous !== null && kept.includes("database")
          ? previous.exposed_schemas
          : exposed && {
              values: [...exposed.values].sort(compareText),
              source: exposed.source,
            },
      // One entry per id.
      findings: [...new Map(findings.map((entry) => [entry.id, entry])).values()].sort(byId),
      skipped: skipped && [...skipped].sort((a, b) => compareText(a.path, b.path)),
    },
    kept,
    retained,
  };
}

/** A baseline that records nothing yet covers every input, so that everything is new against it. */
export function emptyBaseline(report: AuditReport, pack: RulePack): Baseline {
  const { baseline } = makeBaseline(report, pack, null);
  const covered: BaselineInput = { status: "scanned", gaps: [] };
  return {
    ...baseline,
    inputs: { database: covered, code: covered, "project-config": covered },
    findings: [],
  };
}
