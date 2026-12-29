// The migration plan: pure functions of the definition, the findings and the extracted facts.
import { evaluate } from "../engine/match.ts";
import { compareText } from "../model/canonical.ts";
import type { InputStatus } from "../model/enumerations.ts";
import type { FactBase } from "../model/facts.ts";
import type { Finding } from "../model/finding.ts";
import type {
  FactsTrigger,
  Plan,
  PlanAfter,
  PlanBecause,
  PlanDefinition,
  PlanStep,
  PlanStepDefinition,
} from "../model/plan.ts";
import { splitFindings, type AuditReport } from "../model/report.ts";

/** Every report is planned with the stand-ins that findings name; no option says otherwise. */
export const SHIMS_ASSUMED = true;

/** For each step with a `facts` trigger that is met or cannot be told, which of the two it is. */
export type FactTriggers = Partial<Record<string, FactsTrigger>>;

export interface PlanInput extends Pick<AuditReport, "findings" | "rules"> {
  facts: FactTriggers;
}

/**
 * A `facts` trigger is met when one subject outside the managed schemas matches. With no match and
 * without a complete scan of the database it is unknown.
 */
export function factTriggers(
  { steps }: PlanDefinition,
  facts: FactBase | null,
  database: InputStatus,
  managedSchemas: readonly string[],
): FactTriggers {
  const managed = new Set(managedSchemas);
  const triggers: FactTriggers = {};
  for (const { id, trigger } of steps.steps) {
    if (typeof trigger !== "object" || !("facts" in trigger)) continue;
    const met = (facts?.subjects ?? []).some(
      ({ subject, facts: held, exposed }) =>
        !managed.has(subject.schema ?? "") &&
        evaluate(trigger.facts, { subject, facts: held, exposed }) !== null,
    );
    if (met) triggers[id] = "met";
    else if (database !== "scanned") triggers[id] = "unknown";
  }
  return triggers;
}

/** The `facts` triggers an already computed plan holds. */
export function factTriggersOf(plan: Plan | undefined): FactTriggers {
  return Object.fromEntries((plan?.steps ?? []).map(({ id, because }) => [id, because.facts]));
}

/** Why the step is in the plan, or null when it is not. */
function because(
  { id, trigger }: PlanStepDefinition,
  fired: ReadonlySet<string>,
  facts: FactTriggers,
  shimmed: boolean,
): PlanBecause | null {
  if (trigger === "always") return { always: true };
  if (trigger === "shims") return shimmed ? { shims: true } : null;
  if ("rules" in trigger) {
    const rules = trigger.rules.filter((rule) => fired.has(rule));
    return rules.length === 0 ? null : { rules };
  }
  const met = facts[id];
  return met === undefined ? null : { facts: met };
}

/** The active edges, one entry for each step: relaxed only when every edge to that step is. */
function afterOf(
  { after }: PlanStepDefinition,
  present: ReadonlySet<string>,
  ties: readonly Finding[],
  shims: boolean,
): PlanAfter[] {
  const entries = new Map<string, PlanAfter>();
  for (const { step, when, shim } of after) {
    if (!present.has(step)) continue;
    const found = ties.filter((tie) => when?.includes(tie.rule_id) === true);
    if (when !== undefined && found.length === 0) continue;
    const relaxed = shims && shim !== undefined && found.every((tie) => tie.shim === shim);
    const held = entries.get(step);
    if (!relaxed) entries.set(step, { step });
    else if (held === undefined) entries.set(step, { step, relaxed_by: shim });
  }
  return [...entries.values()];
}

/** The longest path to each step over the edges that hold, counted from 1. */
function layersOf(after: ReadonlyMap<string, readonly PlanAfter[]>): (id: string) => number {
  const layers = new Map<string, number>();
  const layer = (id: string): number => {
    let held = layers.get(id);
    if (held === undefined) {
      const holding = (after.get(id) ?? []).filter((entry) => entry.relaxed_by === undefined);
      held = 1 + Math.max(0, ...holding.map((entry) => layer(entry.step)));
      layers.set(id, held);
    }
    return held;
  };
  return layer;
}

const distinct = (values: readonly (string | undefined)[]): string[] =>
  [...new Set(values.filter((value) => value !== undefined))].sort(compareText);

/**
 * The steps of the definition that apply to these findings, in layers. The findings counted are
 * those of the score's population that are ties; suppressed and experimental ties are only counted.
 */
export function computePlan(
  definition: PlanDefinition,
  input: PlanInput,
  options: { shims: boolean },
): Plan {
  const { stable, experimental, suppressed } = splitFindings(input.findings, input.rules);
  const ties = stable.filter((finding) => finding.severity !== "portable");
  const fired = new Set(ties.map((tie) => tie.rule_id));
  const carried = options.shims ? distinct(ties.map((tie) => tie.shim)) : [];

  const chosen = definition.steps.steps.flatMap((step) => {
    const why = because(step, fired, input.facts, carried.length > 0);
    return why === null ? [] : [{ step, why }];
  });
  const present = new Set(chosen.map(({ step }) => step.id));
  const after = new Map(
    chosen.map(({ step }) => [step.id, afterOf(step, present, ties, options.shims)]),
  );
  const layer = layersOf(after);

  const steps = chosen.map(({ step, why }): PlanStep => {
    const resolves = new Set(step.resolves);
    const listed = ties.filter((tie) => resolves.has(tie.rule_id));
    const own = options.shims ? distinct(listed.map((tie) => tie.shim)) : [];
    return {
      id: step.id,
      title: step.title,
      area: step.area,
      summary: step.summary,
      assessed: step.assessed,
      layer: layer(step.id),
      because: why,
      findings: listed.map((tie) => tie.id),
      only_possible: listed.filter((tie) => tie.confidence === "possible").length,
      shims: why.shims === true ? carried : own,
      after: after.get(step.id) ?? [],
      options: [...step.options],
      sources: step.sources.map((source) => ({ ...source })),
    };
  });
  const planned = new Set(steps.flatMap((step) => step.findings));
  const used = new Set(steps.flatMap((step) => step.options));

  return {
    definition_version: definition.steps.definition_version,
    shims_assumed: options.shims,
    // A stable sort: the steps of one layer keep the order of the definition.
    steps: steps.sort((a, b) => a.layer - b.layer),
    options: structuredClone(definition.options.areas.filter(({ area }) => used.has(area))),
    unplanned: ties.filter((tie) => !planned.has(tie.id)).map((tie) => tie.id),
    suppressed: suppressed.filter((finding) => finding.severity !== "portable").length,
    experimental: experimental.filter((finding) => finding.severity !== "portable").length,
  };
}
