// The plan's steps and options that ship with the package; no caller names another file.
import { fileURLToPath } from "node:url";
import { decode, loadRulePack, readPackFile } from "../engine/pack.ts";
import { parseYaml } from "../engine/yaml.ts";
import { compareText } from "../model/canonical.ts";
import { InputFormatError } from "../model/errors.ts";
import type { OptionsCatalogue, PlanDefinition, PlanStepsDefinition } from "../model/plan.ts";
import type { Rule } from "../model/rule.ts";
import type { Shim } from "../model/shim.ts";
import { validateDocument } from "../model/validate.ts";
import { loadShims } from "../shims/load.ts";

const DIRECTORY = fileURLToPath(new URL("../../data/plan/", import.meta.url));
const STEPS = "steps.yaml";
const OPTIONS = "options.yaml";

export type PlanRule = Pick<Rule, "id" | "severity" | "tie_kind" | "area">;

function refuse(file: string, problem: string, problems: string[] = [problem]): never {
  throw new InputFormatError(`${JSON.stringify(file)}: ${problem}.`, file, problems);
}

function parse(text: string, file: string, schema: "plan-steps" | "plan-options"): unknown {
  const document = parseYaml(text, file);
  const problems = validateDocument(schema, document);
  if (problems.length > 0) refuse(file, `it does not match the ${schema} schema`, problems);
  return document;
}

/** Ids, names and the order of entries; a kind's entries ascend by name, ignoring case. */
function assertCatalogue({ areas }: OptionsCatalogue): void {
  const listed = new Set<string>();
  for (const { area, kinds } of areas) {
    if (listed.has(area)) refuse(OPTIONS, `the area ${area} is listed twice`);
    listed.add(area);
    const ids = new Set<string>();
    for (const { id, entries } of kinds) {
      if (ids.has(id)) refuse(OPTIONS, `the kind ${id} of ${area} is listed twice`);
      ids.add(id);
      entries.slice(1).forEach(({ name }, index) => {
        const before = entries[index]?.name ?? "";
        if (compareText(before.toLowerCase(), name.toLowerCase()) >= 0) {
          refuse(OPTIONS, `the entries of the kind ${id} of ${area} are not in name order`);
        }
      });
    }
  }
}

/** Where a tie is to an open source service, keeping that service is among the options. */
function assertKeepComponent({ areas }: OptionsCatalogue, rules: readonly PlanRule[]): void {
  const kept = new Set(
    areas
      .filter(({ kinds }) =>
        kinds.some(({ entries }) => entries.some((entry) => entry.keep_component === true)),
      )
      .map(({ area }) => area as string),
  );
  const missing = rules.find(
    (rule) =>
      rule.tie_kind === "open-source-service" && rule.area !== "database" && !kept.has(rule.area),
  );
  if (missing !== undefined)
    refuse(OPTIONS, `the area ${missing.area} has no keep_component entry`);
}

/** Every name a step uses is known, and no edge lets a step come after itself. */
function assertSteps(
  { steps }: PlanStepsDefinition,
  catalogue: OptionsCatalogue,
  rules: readonly PlanRule[],
  shims: readonly Pick<Shim, "id" | "answers">[],
): void {
  const ids = new Set<string>();
  for (const { id } of steps) {
    if (ids.has(id)) refuse(STEPS, `the step ${id} is listed twice`);
    ids.add(id);
  }
  const severities = new Map(rules.map((rule) => [rule.id, rule.severity]));
  const answers = new Map(shims.map((shim) => [shim.id, shim.answers]));
  const areas = new Set(catalogue.areas.map(({ area }) => area));
  const resolvedBy = new Map<string, string>();
  for (const { id, trigger, resolves, options, after } of steps) {
    const triggering = typeof trigger === "object" && "rules" in trigger ? trigger.rules : [];
    const named = [...triggering, ...resolves, ...after.flatMap((edge) => edge.when ?? [])];
    const unknown = named.find((rule) => !severities.has(rule));
    if (unknown !== undefined) refuse(STEPS, `the step ${id} names the unknown rule ${unknown}`);
    const conditions = [...triggering, ...after.flatMap((edge) => edge.when ?? [])];
    const portable = conditions.find((rule) => severities.get(rule) === "portable");
    if (portable !== undefined) {
      refuse(STEPS, `the step ${id} waits for the portable rule ${portable}`);
    }
    const area = options.find((option) => !areas.has(option));
    if (area !== undefined) refuse(STEPS, `the step ${id} names the unknown option area ${area}`);
    for (const { step, when, shim } of after) {
      if (!ids.has(step)) refuse(STEPS, `the step ${id} comes after the unknown step ${step}`);
      if (shim === undefined) continue;
      const answered = answers.get(shim);
      if (answered === undefined) refuse(STEPS, `the step ${id} names the unknown shim ${shim}`);
      if (when === undefined) refuse(STEPS, `the step ${id} has an edge with a shim and no when`);
      const unanswered = when.find((rule) => !answered.includes(rule));
      if (unanswered !== undefined) {
        refuse(STEPS, `the step ${id} names the shim ${shim}, which does not answer ${unanswered}`);
      }
    }
    for (const rule of resolves) {
      if (severities.get(rule) === "portable") {
        refuse(STEPS, `the step ${id} resolves the portable rule ${rule}`);
      }
      const other = resolvedBy.get(rule);
      if (other !== undefined) refuse(STEPS, `the rule ${rule} is resolved by ${other} and ${id}`);
      resolvedBy.set(rule, id);
    }
    // Otherwise a finding of the rule alone would leave the step out, and go unplanned.
    const untriggered =
      trigger === "always" || trigger === "shims"
        ? undefined
        : resolves.find((rule) => !triggering.includes(rule));
    if (untriggered !== undefined) {
      refuse(STEPS, `the step ${id} resolves ${untriggered}, which its trigger does not name`);
    }
  }
  const unresolved = rules.find((rule) => rule.severity !== "portable" && !resolvedBy.has(rule.id));
  if (unresolved !== undefined) refuse(STEPS, `no step resolves the rule ${unresolved.id}`);
  assertAcyclic(steps);
}

/** Over every edge, as if all were active. */
function assertAcyclic(steps: PlanStepsDefinition["steps"]): void {
  const after = new Map(steps.map((step) => [step.id, step.after.map((edge) => edge.step)]));
  const done = new Set<string>();
  const open = new Set<string>();
  const visit = (id: string): void => {
    if (done.has(id)) return;
    if (open.has(id)) refuse(STEPS, `the edges make a cycle through the step ${id}`);
    open.add(id);
    for (const next of after.get(id) ?? []) visit(next);
    done.add(id);
  };
  for (const { id } of steps) visit(id);
}

/**
 * The definition two documents hold, checked against the rules and shims it names; throws an
 * `InputFormatError` for any other text.
 */
export function parsePlanDefinition(
  texts: { steps: string; options: string },
  rules: readonly PlanRule[],
  shims: readonly Pick<Shim, "id" | "answers">[],
): PlanDefinition {
  const options = parse(texts.options, OPTIONS, "plan-options") as OptionsCatalogue;
  assertCatalogue(options);
  const steps = parse(texts.steps, STEPS, "plan-steps") as PlanStepsDefinition;
  assertSteps(steps, options, rules, shims);
  assertKeepComponent(options, rules);
  return { steps, options };
}

export function loadPlanDefinition(
  rules: readonly PlanRule[],
  shims: readonly Pick<Shim, "id" | "answers">[],
): PlanDefinition {
  const read = (file: string): string => decode(file, readPackFile(DIRECTORY, file));
  return parsePlanDefinition({ steps: read(STEPS), options: read(OPTIONS) }, rules, shims);
}

let shipped: PlanDefinition | undefined;

/**
 * The shipped definition, checked against the built-in pack and shims whatever pack a run uses: the
 * findings of another pack's rules are listed as unplanned.
 */
export function shippedPlanDefinition(): PlanDefinition {
  shipped ??= loadPlanDefinition(loadRulePack().rules, loadShims().shims);
  return shipped;
}
