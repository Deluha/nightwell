import { propagate } from "./closure.ts";
import { evaluate, type Match } from "./match.ts";
import type { FactBase } from "../model/facts.ts";
import { findingId, qualifiedName, type Finding, type Subject } from "../model/finding.ts";
import type { Rule, RulePack } from "../model/rule.ts";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A function is told apart from its overloads by its signature. */
function subjectName(subject: Subject): string {
  const name = qualifiedName(subject);
  return subject.kind === "function" && subject.signature !== null
    ? `${name}(${subject.signature})`
    : name;
}

// One pass, so a replaced value that looks like a placeholder is never expanded again. The text is
// not encoded here; each renderer encodes for its output.
function render(template: string, subject: Subject, matched: string): string {
  return template.replace(/\{(subject|matched)\}/g, (_, name: string) =>
    name === "subject" ? subjectName(subject) : matched,
  );
}

function direct(rule: Rule, subject: Subject, match: Match): Finding {
  const matched = match.evidence?.value ?? qualifiedName(subject);
  return {
    id: findingId(rule.id, subject),
    rule_id: rule.id,
    area: rule.area,
    category: rule.category,
    severity: rule.severity,
    confidence: match.confidence,
    tie_kind: rule.tie_kind,
    target: match.target,
    subject,
    location: { input: "database" },
    // A match on the subject alone has no fact behind it; the catalog stated the subject itself.
    evidence: { fact_source: match.evidence?.source ?? "catalog-dependency", matched, path: [] },
    message: render(rule.message, subject, matched),
    sources: rule.sources,
  };
}

/**
 * Every rule over every subject, then the closure over the call edges. Deprecated rules still run;
 * the renderers separate experimental findings by the report's rule list.
 */
export function runRules(
  pack: RulePack,
  facts: FactBase,
): { findings: Finding[]; capped: boolean } {
  const databaseTarget = { subject: null, facts: facts.database, exposed: false };
  const templates = new Map<string, string>();
  const found: Finding[] = [];
  for (const rule of pack.rules) {
    templates.set(rule.id, rule.message);
    if (rule.applies_when !== undefined && evaluate(rule.applies_when, databaseTarget) === null) {
      continue;
    }
    for (const { subject, facts: subjectFacts, exposed } of facts.subjects) {
      const match = evaluate(rule.match, { subject, facts: subjectFacts, exposed });
      if (match !== null) found.push(direct(rule, subject, match));
    }
  }

  const closure = propagate(
    found,
    facts.calls,
    (origin, caller, path, confidence, target): Finding => ({
      ...origin,
      id: findingId(origin.rule_id, caller),
      confidence,
      target,
      subject: caller,
      evidence: { fact_source: "transitive", matched: origin.evidence.matched, path },
      message: render(templates.get(origin.rule_id) ?? "", caller, origin.evidence.matched),
    }),
  );

  const findings = [...found, ...closure.findings].sort(
    (a, b) =>
      compareText(a.area, b.area) || compareText(a.rule_id, b.rule_id) || compareText(a.id, b.id),
  );
  return { findings, capped: closure.capped };
}
