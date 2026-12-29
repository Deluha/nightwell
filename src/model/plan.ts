// The migration plan: the shipped definition of its steps and options, and the plan a report carries.
import { FEATURE_AREAS, type FeatureArea } from "./areas.ts";
import type { SourceRef } from "./finding.ts";
import type { Matcher } from "./rule.ts";

/** A plan step and an option kind are named so. */
export const PLAN_ID_PATTERN = "^[a-z0-9-]+$";

/** The areas the options catalogue covers. */
export type OptionArea = Exclude<FeatureArea, "database">;
export const OPTION_AREAS: readonly OptionArea[] = FEATURE_AREAS.filter(
  (area): area is OptionArea => area !== "database",
);

/** Whether a `facts` trigger is met, or cannot be told without a complete scan of the database. */
export const FACTS_TRIGGERS = ["met", "unknown"] as const;
export type FactsTrigger = (typeof FACTS_TRIGGERS)[number];

export type PlanTrigger = "always" | "shims" | { rules: string[] } | { facts: Matcher };

/**
 * The step comes after `step`. Hard without `shim`. With `when`, it holds only when one of those
 * rules has a finding; with `shim` too, it is relaxed when every such finding carries that shim.
 */
export interface PlanEdge {
  step: string;
  when?: string[];
  shim?: string;
}

export interface PlanStepDefinition {
  id: string;
  title: string;
  area: FeatureArea;
  summary: string;
  /** False when no scan reads what the step is about: it is confirmed by hand. */
  assessed: boolean;
  trigger: PlanTrigger;
  /** The rules whose findings the step lists. */
  resolves: string[];
  options: OptionArea[];
  sources: SourceRef[];
  after: PlanEdge[];
}

/** The document of `data/plan/steps.yaml`. */
export interface PlanStepsDefinition {
  schema_version: 1;
  definition_version: number;
  steps: PlanStepDefinition[];
}

export interface OptionEntry {
  name: string;
  url: string;
  licence: string;
  /** The date the entry was checked against the criteria. */
  checked: string;
  /** Present when the entry is the service in use, run by the project itself. */
  keep_component?: true;
}

export interface OptionKind {
  id: string;
  title: string;
  /** In name order; the order is no ranking. */
  entries: OptionEntry[];
}

export interface OptionGroup {
  area: OptionArea;
  kinds: OptionKind[];
}

/** The document of `data/plan/options.yaml`. */
export interface OptionsCatalogue {
  schema_version: 1;
  /** What an entry meets to be listed. */
  criteria: string[];
  areas: OptionGroup[];
}

export interface PlanDefinition {
  steps: PlanStepsDefinition;
  options: OptionsCatalogue;
}

/** Why a step is in the plan. */
export interface PlanBecause {
  always?: true;
  /** The rules of the step's trigger that have findings. */
  rules?: string[];
  facts?: FactsTrigger;
  shims?: true;
}

export interface PlanAfter {
  step: string;
  /** Present when the order need not be kept, because this shim stands in meanwhile. */
  relaxed_by?: string;
}

export interface PlanStep {
  id: string;
  title: string;
  area: FeatureArea;
  summary: string;
  assessed: boolean;
  /** From 1; a step's layer is above that of every step it has to come after. */
  layer: number;
  because: PlanBecause;
  /** Finding ids. */
  findings: string[];
  /** How many of `findings` are only possible. */
  only_possible: number;
  /** The shims the step's findings carry; empty when shims are not assumed. */
  shims: string[];
  after: PlanAfter[];
  options: OptionArea[];
  sources: SourceRef[];
}

export interface Plan {
  definition_version: number;
  shims_assumed: boolean;
  /**
   * By layer. The steps of one layer have no order among themselves: the order they are listed in is
   * that of the definition, for display only.
   */
  steps: PlanStep[];
  /** The catalogue's entries for the areas the steps name. */
  options: OptionGroup[];
  /** The ids of findings no step lists, such as those of an external pack's rules. */
  unplanned: string[];
  /** How many suppressed findings that are ties were left out. */
  suppressed: number;
  /** How many ties of experimental rules were left out: no step lists them. */
  experimental: number;
}
