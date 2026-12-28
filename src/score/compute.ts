// The dependency score: pure functions of a definition, findings and extracted facts.
import { evaluate } from "../engine/match.ts";
import { FEATURE_AREAS, type FeatureArea } from "../model/areas.ts";
import {
  CONFIDENCES,
  SEVERITIES,
  TIE_KINDS,
  TIE_SEVERITIES,
  type Band,
  type Severity,
  type TieSeverity,
} from "../model/enumerations.ts";
import type { FactBase } from "../model/facts.ts";
import {
  columnGrantRelation,
  qualifiedName,
  RELATION_SUBJECT_KINDS,
  splitParent,
  subjectKey,
  TABLE_SCOPED_KINDS,
  type Finding,
  type Subject,
} from "../model/finding.ts";
import { splitFindings, type AuditReport, type RuleSummary } from "../model/report.ts";
import type {
  AreaScore,
  ConfidenceTies,
  Score,
  ScoreDefinition,
  ScoreShare,
} from "../model/score.ts";

export type Shares = Partial<Record<FeatureArea, ScoreShare | null>>;

type Tie = Finding & { severity: TieSeverity };

const isTie = (finding: Finding): finding is Tie => finding.severity !== "portable";

const RELATION_KINDS: ReadonlySet<string> = new Set(Object.values(RELATION_SUBJECT_KINDS));

/**
 * The database object a subject is counted as. A grant is the object its privilege is on (a column
 * grant its relation), so every grantee, privilege and other finding on that object shares one key;
 * default privileges are their schema, or one item where they name none. Any other subject is itself.
 */
function objectKey(subject: Subject): string {
  const { kind, schema, name, signature, parent } = subject;
  if (kind === "default-privilege") return JSON.stringify(["schema", schema]);
  const on = kind === "grant" ? splitParent(parent ?? "", kind)?.[0] : kind;
  if (kind === "grant" && on === "column") {
    const relation = columnGrantRelation(name);
    return JSON.stringify(["relation", qualifiedName({ schema, name: relation })]);
  }
  if (on === "sequence" || RELATION_KINDS.has(on ?? ""))
    return JSON.stringify(["relation", qualifiedName(subject)]);
  switch (on) {
    case "function":
      return JSON.stringify([on, schema, name, signature]);
    case "schema":
      return JSON.stringify([on, name]);
    case "type":
      return JSON.stringify([on, qualifiedName(subject)]);
    case "database":
      return JSON.stringify([on]);
    default:
      return subjectKey(subject);
  }
}

/** What a finding is counted as: a database object, a place in the code or a key of a file. */
function itemKey({ subject, location }: Finding): string {
  switch (location.input) {
    case "database":
      return JSON.stringify([location.input, objectKey(subject)]);
    case "code":
      return JSON.stringify([location.input, location.file, location.line, location.column]);
    case "project-config":
      return JSON.stringify([location.input, location.file, location.key]);
  }
}

const severityRank = (severity: Severity): number => SEVERITIES.indexOf(severity);
const kindRank = ({ tie_kind: kind }: Finding): number =>
  kind === null ? TIE_KINDS.length : TIE_KINDS.indexOf(kind);

/** Each item once, as its worst finding: the highest severity, then the first tie kind. */
function worstByItem(ties: readonly Tie[]): Tie[] {
  const worst = new Map<string, Tie>();
  for (const tie of ties) {
    const key = itemKey(tie);
    const held = worst.get(key);
    const difference =
      held === undefined ? 1 : severityRank(tie.severity) - severityRank(held.severity);
    if (
      held === undefined ||
      difference > 0 ||
      (difference === 0 && kindRank(tie) < kindRank(held))
    )
      worst.set(key, tie);
  }
  return [...worst.values()];
}

function confidenceTies(ties: readonly Tie[], perItem: ReadonlySet<string>): ConfidenceTies[] {
  return CONFIDENCES.map((confidence) => {
    const items = worstByItem(ties.filter((tie) => tie.confidence === confidence));
    const byShim = items.filter((item) => !perItem.has(itemKey(item))).length;
    return {
      confidence,
      resolutions: { shim: byShim, per_item: items.length - byShim },
      severities: Object.fromEntries(
        TIE_SEVERITIES.map((severity) => [
          severity,
          items.filter((item) => item.severity === severity).length,
        ]),
      ) as ConfidenceTies["severities"],
      tie_kinds: Object.fromEntries(
        TIE_KINDS.map((kind) => [kind, items.filter((item) => item.tie_kind === kind).length]),
      ) as ConfidenceTies["tie_kinds"],
    };
  });
}

function bandOf(definition: ScoreDefinition, ties: readonly Tie[]): Band {
  const items = worstByItem(
    ties.filter((tie) => definition.band_confidences.includes(tie.confidence)),
  );
  const redesign = items.filter((item) => item.severity === "needs-redesign").length;
  let band: Band = "none";
  for (const next of ["low", "medium", "high"] as const) {
    const threshold = definition.bands[next];
    const met =
      items.length >= threshold.ties ||
      (threshold.redesign !== undefined && redesign >= threshold.redesign);
    if (met) band = next;
  }
  return band;
}

/**
 * The share of each area that declares one: the members of its population among the extracted
 * subjects, and those of them a counted finding of that area ties. A finding on a part of a relation
 * counts as the relation; a policy is a member of its own. An empty population gives no share.
 */
export function computeShares(
  definition: ScoreDefinition,
  facts: FactBase,
  findings: readonly Finding[],
  rules: readonly Pick<RuleSummary, "id" | "status">[],
  managedSchemas: readonly string[],
): Shares {
  const managed = new Set(managedSchemas);
  const counted = splitFindings(findings, rules)
    .stable.filter(isTie)
    .filter((tie) => definition.band_confidences.includes(tie.confidence));
  const shares: Shares = {};
  for (const area of FEATURE_AREAS) {
    const share = definition.areas[area].share;
    if (share === null) continue;
    const members = new Map<string, Subject>();
    for (const { subject, facts: held, exposed } of facts.subjects) {
      if (share.outside_managed_schemas && managed.has(subject.schema ?? "")) continue;
      if (evaluate(share.match, { subject, facts: held, exposed }) === null) continue;
      members.set(subjectKey(subject), subject);
    }
    const relations = new Map(
      [...members]
        .filter(([, subject]) => RELATION_KINDS.has(subject.kind))
        .map(([key, subject]) => [qualifiedName(subject), key]),
    );
    const tied = new Set<string>();
    for (const { area: of, subject } of counted) {
      if (of !== area) continue;
      const part = subject.kind !== "policy" && TABLE_SCOPED_KINDS.includes(subject.kind);
      const key = part ? relations.get(subject.parent ?? "") : subjectKey(subject);
      if (key !== undefined && members.has(key)) tied.add(key);
    }
    shares[area] = members.size === 0 ? null : { tied: tied.size, total: members.size };
  }
  return shares;
}

/** The score of a report's inputs and findings; the shares come from the analysis of the database. */
export function computeScore(
  definition: ScoreDefinition,
  report: Pick<AuditReport, "inputs" | "findings" | "rules">,
  shares: Shares,
): Score {
  const counted = splitFindings(report.findings, report.rules).stable.filter(isTie);
  // One counted tie without a shim, in any area and confidence, leaves its item to be resolved by hand.
  const perItem = new Set(counted.filter((tie) => tie.shim === undefined).map(itemKey));
  const areas = FEATURE_AREAS.map((area): AreaScore => {
    const { inputs } = definition.areas[area];
    const gaps = inputs
      .map((input) => ({ input, status: report.inputs[input] }))
      .filter(({ status }) => status !== "scanned");
    if (inputs.every((input) => report.inputs[input] === "not-provided")) {
      return { area, status: "not-scanned", gaps, band: null, ties: null, share: null };
    }
    const ties = counted.filter((tie) => tie.area === area);
    return {
      area,
      status: gaps.length === 0 ? "scanned" : "incomplete",
      gaps,
      band: bandOf(definition, ties),
      ties: confidenceTies(ties, perItem),
      share: shares[area] ?? null,
    };
  });
  return { definition_version: definition.definition_version, areas };
}

/** The shares an already computed score holds. */
export function sharesOf(score: Score | undefined): Shares {
  return Object.fromEntries((score?.areas ?? []).map(({ area, share }) => [area, share]));
}
