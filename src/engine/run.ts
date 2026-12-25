import { propagate } from "./closure.ts";
import { evaluate, type Match } from "./match.ts";
import { MESSAGE_PLACEHOLDERS } from "./pack.ts";
import { compareText } from "../model/canonical.ts";
import { confidenceRank, type Confidence } from "../model/enumerations.ts";
import type { FactBase } from "../model/facts.ts";
import {
  findingId,
  qualifiedName,
  subjectDisplay,
  subjectKey,
  type Finding,
  type Subject,
} from "../model/finding.ts";
import { ruleInput, type Rule, type RulePack } from "../model/rule.ts";

// One pass, so a replaced value that looks like a placeholder is never expanded again. The text is
// not encoded here; each renderer encodes for its output. The names are `MESSAGE_PLACEHOLDERS`.
export function renderMessage(template: string, subject: Subject, matched: string): string {
  // Typed by the list, so a placeholder the loader accepts cannot lack a value.
  const values: Record<(typeof MESSAGE_PLACEHOLDERS)[number], string> = {
    subject: subjectDisplay(subject),
    matched,
    schema: subject.schema ?? "",
  };
  return template.replace(/\{([^{}]*)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? values[name as keyof typeof values] : whole,
  );
}

/** What `{matched}` shows: a privilege fact, `role:PRIVILEGE`, as its role; any other fact as is. */
function shown(evidence: Match["evidence"], fallback: string): string {
  if (evidence === null) return fallback;
  return evidence.kind === "privilege"
    ? evidence.value.slice(0, evidence.value.lastIndexOf(":"))
    : evidence.value;
}

/** The weaker of the match's confidence and the rule's own, when it has one. */
export function capped(confidence: Confidence, ceiling: Confidence | undefined): Confidence {
  return ceiling !== undefined && confidenceRank(ceiling) > confidenceRank(confidence)
    ? ceiling
    : confidence;
}

function direct(
  rule: Rule,
  subject: Subject,
  match: Match,
  ceiling: Confidence | undefined,
): Finding {
  const matched = match.evidence?.value ?? qualifiedName(subject);
  return {
    id: findingId(rule.id, subject),
    rule_id: rule.id,
    area: rule.area,
    category: rule.category,
    severity: rule.severity,
    confidence: capped(capped(match.confidence, rule.confidence), ceiling),
    tie_kind: rule.tie_kind,
    target: match.target,
    subject,
    location: { input: "database" },
    // A match on the subject alone has no fact behind it; the catalog stated the subject itself.
    evidence: { fact_source: match.evidence?.source ?? "catalog-dependency", matched, path: [] },
    message: renderMessage(rule.message, subject, shown(match.evidence, matched)),
    sources: rule.sources,
  };
}

/** The order of the findings of a report: by area, rule id, then id. */
export const compareFindings = (a: Finding, b: Finding): number =>
  compareText(a.area, b.area) || compareText(a.rule_id, b.rule_id) || compareText(a.id, b.id);

/**
 * Every rule over every subject, then the closure over the call edges. Deprecated rules still run;
 * the renderers separate experimental findings by the report's rule list.
 */
export function runRules(
  pack: RulePack,
  facts: FactBase,
  /** The subjects (by key) whose findings may be no stronger than `ceiling`. */
  limit: { subjects: ReadonlySet<string>; ceiling: Confidence } | null = null,
): { findings: Finding[]; capped: boolean } {
  const databaseTarget = { subject: null, facts: facts.database, exposed: false };
  const found: Finding[] = [];
  for (const rule of pack.rules) {
    // Rules of the code are run over the code, by code.ts.
    if (ruleInput(rule.id) !== "db") continue;
    if (rule.applies_when !== undefined && evaluate(rule.applies_when, databaseTarget) === null) {
      continue;
    }
    for (const { subject, facts: subjectFacts, exposed } of facts.subjects) {
      const match = evaluate(rule.match, { subject, facts: subjectFacts, exposed });
      if (match !== null)
        found.push(
          direct(
            rule,
            subject,
            match,
            limit?.subjects.has(subjectKey(subject)) ? limit.ceiling : undefined,
          ),
        );
    }
  }

  const closure = propagate(
    found,
    facts.calls,
    (origin, caller, path, confidence, target): Finding => ({
      ...origin,
      id: findingId(origin.rule_id, caller),
      confidence: capped(
        confidence,
        limit?.subjects.has(subjectKey(caller)) ? limit.ceiling : undefined,
      ),
      target,
      subject: caller,
      evidence: { fact_source: "transitive", matched: origin.evidence.matched, path },
      // A fixed text, not the rule's: the rule's template describes the origin's own tie.
      message: `${subjectDisplay(caller)} reaches ${origin.evidence.matched} through ${path.slice(1).join(" → ")}.`,
    }),
  );

  const findings = [...found, ...closure.findings].sort(compareFindings);
  return { findings, capped: closure.capped };
}
