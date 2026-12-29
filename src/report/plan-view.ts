// What both forms of the plan say, before either encodes it: the two differ in layout only.
import { compareText } from "../model/canonical.ts";
import { INPUTS, TIE_KINDS, type Input, type InputStatus } from "../model/enumerations.ts";
import type { Finding } from "../model/finding.ts";
import type { OptionGroup, Plan, PlanStep } from "../model/plan.ts";
import { splitFindings, type AuditReport, type InstalledShim } from "../model/report.ts";
import { distinctEnd, groups, marked, placed } from "./select.ts";
import { spaced } from "./wording.ts";

/** How many subjects of a rule each form lists without --verbose. */
export const SUBJECTS_LISTED = { terminal: 3, markdown: 20 } as const;

export const NO_DESTINATION = "Nightwell recommends no destination.";
export const LAYER_ORDER = "Steps in one layer have no order between them.";
export const NOT_ASSESSED_STEP = "Not assessed by Nightwell; confirm by hand.";
export const UNKNOWN_STEP =
  "Whether this step applies is unknown: the database was not completely scanned.";

const SHIMS_ASSUMED =
  "Interim shims are assumed: where a step names a shim, the order marked so need not be kept.";
const NO_SHIMS = "No interim shim is assumed.";

const STATE: Record<InputStatus, string> = {
  scanned: "scanned",
  incomplete: "incomplete",
  "not-provided": "not scanned",
};

/** The inputs whose absence leaves steps out of the plan. */
const MISSING: Partial<Record<Input, string>> = {
  database:
    "The database was not scanned, so steps triggered by database findings are missing from the plan, not absent from the project.",
  code: "The code was not scanned, so steps triggered by code findings are missing from the plan, not absent from the project.",
  "project-config":
    "The project configuration was not read, so steps triggered by configuration findings are missing from the plan, not absent from the project.",
};

export const inputStates = ({
  inputs,
}: Pick<AuditReport, "inputs">): { input: Input; state: string }[] =>
  INPUTS.map((input) => ({ input, state: STATE[inputs[input]] }));

export const missingInputs = ({ inputs }: AuditReport): string[] =>
  INPUTS.flatMap((input) => {
    const sentence = inputs[input] === "not-provided" ? MISSING[input] : undefined;
    return sentence === undefined ? [] : [sentence];
  });

export const shimsSentence = (plan: Plan): string =>
  plan.shims_assumed ? SHIMS_ASSUMED : NO_SHIMS;

/** A count of ties by their kind, in the kinds' order: kinds are never added together. */
function byTieKind(findings: readonly Finding[]): string {
  const counts = [...TIE_KINDS, null].flatMap((kind) => {
    const count = findings.filter((finding) => finding.tie_kind === kind).length;
    return count === 0 ? [] : [`${kind ?? "none"} ${count}`];
  });
  return counts.length === 0 ? "0" : counts.join(", ");
}

/** The findings the plan lists under no step, in words. */
export function leftOut(report: AuditReport, plan: Plan): string[] {
  const unplanned = new Set(plan.unplanned);
  const { experimental, suppressed } = splitFindings(report.findings, report.rules);
  const apart = experimental.filter((finding) => finding.severity !== "portable");
  const portable = report.findings.filter((finding) => finding.severity === "portable").length;
  return [
    `Unplanned findings (no step lists them): ${byTieKind(
      report.findings.filter((finding) => unplanned.has(finding.id)),
    )}`,
    `Suppressed findings left out: ${byTieKind(
      suppressed.filter((finding) => finding.severity !== "portable"),
    )}`,
    ...(apart.length === 0 ? [] : [`Ties of experimental rules, not planned: ${byTieKind(apart)}`]),
    ...(portable === 0 ? [] : [`Portable findings left out (not ties): ${portable}`]),
  ];
}

export interface SubjectView {
  name: string;
  /** The end of the name that a cut keeps. */
  tail: string;
  /** What follows the name and is never cut. */
  marks: string;
}

export interface StepView {
  step: PlanStep;
  /** The step's interim shims, each with what the scanned database already holds of it. */
  shims: { id: string; installed: InstalledShim[] }[];
  /** The step's findings by rule: rules by area and id, as in the audit's summary; subjects sorted. */
  findings: { title: string; count: string; subjects: SubjectView[] }[];
  after: { title: string; shim: string | undefined }[];
  options: OptionGroup[];
}

/** A shim is held as itself, as a variant of it, or both. */
function shimsOf(report: AuditReport, step: PlanStep): StepView["shims"] {
  return step.shims.map((id) => ({
    id,
    installed: (report.installed_shims ?? []).filter(
      (shim) => shim.id === id || shim.variant_of === id,
    ),
  }));
}

/**
 * The entries of a step's interim-shim list, each as the parts the asking form joins. The scanned
 * database may be either side of the move, so a note says only that the shim is on it.
 */
export function shimEntries<Part>(
  shims: StepView["shims"],
  asId: (id: string) => Part,
  asText: (text: string) => Part,
): Part[][] {
  return shims.map(({ id, installed }) => {
    const notes = installed.map((shim) => {
      const held = [asText("already on the scanned database: "), asText(spaced(shim.state))];
      return shim.id === id
        ? held
        : [asText("its variant "), asId(shim.id), asText(" is "), ...held];
    });
    if (notes.length === 0) return [asId(id)];
    const joined = notes.flatMap((note, at) => (at === 0 ? note : [asText("; "), ...note]));
    return [asId(id), asText(" ("), ...joined, asText(")")];
  });
}

/** The steps by layer, with what each names looked up. Nothing here is encoded. */
export function planLayers(report: AuditReport, plan: Plan): [number, StepView[]][] {
  const found = new Map(report.findings.map((finding) => [finding.id, finding]));
  const rules = new Map(report.rules.map((rule) => [rule.id, rule.title]));
  const titles = new Map(plan.steps.map((step) => [step.id, step.title]));
  const view = (step: PlanStep): StepView => {
    const own = step.findings.flatMap((id) => found.get(id) ?? []);
    return {
      step,
      shims: shimsOf(report, step),
      findings: groups(own).map(({ ruleId, findings }) => ({
        title: rules.get(ruleId) ?? ruleId,
        count: byTieKind(findings),
        subjects: [...findings]
          .sort((a, b) => compareText(marked(a), marked(b)))
          .map((finding) => {
            const name = placed(finding);
            const possible = finding.confidence === "possible" ? " (possible)" : "";
            const marks = `${marked(finding).slice(name.length)}${possible}`;
            return { name, tail: distinctEnd(finding, name), marks };
          }),
      })),
      after: step.after.map(({ step: id, relaxed_by }) => ({
        title: titles.get(id) ?? id,
        shim: relaxed_by,
      })),
      options: plan.options.filter(({ area }) => step.options.includes(area)),
    };
  };
  const layers = new Map<number, StepView[]>();
  for (const step of plan.steps) {
    layers.set(step.layer, [...(layers.get(step.layer) ?? []), view(step)]);
  }
  return [...layers].sort(([a], [b]) => a - b);
}
