// The rules of the code, over the calls the scan followed, and the inline directives that suppress
// their findings. What a finding says of a call is its shape and place, never an argument (R9).
import { leaves } from "./pack.ts";
import { valueMatches } from "./match.ts";
import { capped, compareFindings, renderMessage } from "./run.ts";
import { suppress } from "./suppress.ts";
import type { Directive } from "../codescan/facts.ts";
import type { FactoryCall, SdkCall, Segment } from "../codescan/track.ts";
import { compareText } from "../model/canonical.ts";
import { REASON_PATTERN, type AnalysisConfig } from "../model/config.ts";
import { codeFindingId, type Finding, type Subject } from "../model/finding.ts";
import type { AuditReport, RuleSummary } from "../model/report.ts";
import {
  packNameOf,
  ruleInput,
  type ArgumentMatcher,
  type Matcher,
  type Rule,
  type RulePack,
} from "../model/rule.ts";

export type FileDirective = Directive & { file: string };

export interface CodeFacts {
  calls: readonly SdkCall[];
  factories: readonly FactoryCall[];
  directives: readonly FileDirective[];
}

export interface CodeOptions {
  config?: AnalysisConfig | undefined;
  /** Whether inline directives suppress. */
  inline: boolean;
  /** True for a reason that may not be shown; its directive then suppresses nothing. */
  refuses: (reason: string) => boolean;
}

/** A directive that did not do what it says. */
export interface DirectiveNote {
  file: string;
  line: number;
  why: "no-reason" | "unknown-rule" | "unused";
}

type Call = SdkCall | FactoryCall;

const isFactory = (call: Call): call is FactoryCall => "package" in call;

/** A trailing `*` stands for one or more further members; without it the path is the whole one. */
function pathMatches(pattern: string, segments: readonly Segment[]): boolean {
  const parts = pattern.split(".");
  const open = parts.at(-1) === "*";
  if (open) parts.pop();
  return (
    (open ? segments.length > parts.length : segments.length === parts.length) &&
    parts.every((part, index) => segments[index]?.name === part)
  );
}

function argumentMatches(matcher: ArgumentMatcher, segments: readonly Segment[]): boolean {
  const passes = (text: string | null): boolean =>
    "present" in matcher || (text !== null && valueMatches(matcher.value, text));
  return segments.some(({ values = [] }) => {
    if ("position" in matcher) {
      const found = values[matcher.position - 1];
      return found !== undefined && passes(found.text);
    }
    return values.some(({ properties }) => {
      const found = properties?.get(matcher.key);
      return found !== undefined && passes(found);
    });
  });
}

function holds(matcher: Matcher, call: Call): boolean {
  if ("all" in matcher) return matcher.all.every((child) => holds(child, call));
  if ("any" in matcher) return matcher.any.some((child) => holds(child, call));
  if ("not" in matcher) return !holds(matcher.not, call);
  if ("sdk-factory" in matcher) {
    const spec = matcher["sdk-factory"];
    return (
      isFactory(call) &&
      valueMatches(spec.package, call.package) &&
      valueMatches(spec.name, call.call)
    );
  }
  if ("sdk-call" in matcher) {
    return !isFactory(call) && pathMatches(matcher["sdk-call"], call.segments);
  }
  return "sdk-argument" in matcher && argumentMatches(matcher["sdk-argument"], call.segments);
}

/** A rule that asks for factories alone or calls alone looks at those; any other at both. */
function looksAt(rule: Rule, facts: CodeFacts): readonly Call[] {
  const kinds = new Set(leaves(rule.match).flatMap((leaf) => Object.keys(leaf)));
  if (kinds.has("sdk-factory") && !kinds.has("sdk-call")) return facts.factories;
  if (kinds.has("sdk-call") && !kinds.has("sdk-factory")) return facts.calls;
  return [...facts.calls, ...facts.factories];
}

function finding(rule: Rule, call: Call, ordinal: number): Finding {
  const subject: Subject = {
    kind: "code-call",
    schema: null,
    name: call.call,
    signature: null,
    parent: call.file,
  };
  const { file, line, column, symbol } = call;
  return {
    id: codeFindingId(rule.id, call, ordinal),
    rule_id: rule.id,
    area: rule.area,
    category: rule.category,
    severity: rule.severity,
    confidence: capped(call.confidence, rule.confidence),
    tie_kind: rule.tie_kind,
    target: call.target ?? "static",
    subject,
    location: { input: "code", file, line, column, symbol },
    evidence: { fact_source: call.source, matched: call.call, path: [] },
    message: renderMessage(rule.message, subject, call.call),
    sources: rule.sources,
  };
}

function ofRule(rule: Rule, facts: CodeFacts): Finding[] {
  const matched = looksAt(rule, facts)
    .filter((call) => holds(rule.match, call))
    .sort((a, b) => compareText(a.file, b.file) || a.line - b.line || a.column - b.column);
  const seen = new Map<string, number>();
  return matched.map((call) => {
    const key = JSON.stringify([call.file, call.symbol, call.call]);
    const ordinal = (seen.get(key) ?? 0) + 1;
    seen.set(key, ordinal);
    return finding(rule, call, ordinal);
  });
}

const REASON = new RegExp(REASON_PATTERN, "u");

/** Marks the findings on the line after a directive that names their rule, and reports the others. */
function applyDirectives(
  findings: readonly Finding[],
  directives: readonly FileDirective[],
  known: ReadonlySet<string>,
  refuses: CodeOptions["refuses"],
): { findings: Finding[]; notes: DirectiveNote[] } {
  const notes: DirectiveNote[] = [];
  const byLine = new Map<string, { directive: FileDirective; reason: string; used: boolean }[]>();
  for (const directive of directives) {
    const { file, line, rules, reason } = directive;
    if (reason === null || reason.trim() === "" || !REASON.test(reason) || refuses(reason)) {
      notes.push({ file, line, why: "no-reason" });
    } else if (rules.length === 0 || rules.some((id) => !known.has(id))) {
      notes.push({ file, line, why: "unknown-rule" });
    } else {
      const key = JSON.stringify([file, line + 1]);
      const held = byLine.get(key) ?? [];
      byLine.set(key, held);
      held.push({ directive, reason, used: false });
    }
  }
  const marked = findings.map((one): Finding => {
    if (one.location.input !== "code") return one;
    const held = byLine.get(JSON.stringify([one.location.file, one.location.line]));
    const found = held?.find(({ directive }) => directive.rules.includes(one.rule_id));
    if (found === undefined) return one;
    found.used = true;
    // A suppression of the configuration that applies wins.
    if (one.suppression?.expired === false) return one;
    const suppression = {
      reason: found.reason,
      expires: null,
      expired: false,
      by: "inline" as const,
    };
    return { ...one, suppression };
  });
  for (const { directive, used } of [...byLine.values()].flat()) {
    if (!used) notes.push({ file: directive.file, line: directive.line, why: "unused" });
  }
  notes.sort((a, b) => compareText(a.file, b.file) || a.line - b.line);
  return { findings: marked, notes };
}

/** The report with the findings of the code rules, and what became of the inline directives. */
export function joinCode(
  report: AuditReport,
  pack: RulePack,
  facts: CodeFacts,
  options: CodeOptions,
): { report: AuditReport; notes: DirectiveNote[]; ignored: number } {
  const settings = options.config?.config;
  const off = new Set((settings?.rules_off ?? []).map((entry) => entry.rule));
  const rules = pack.rules.filter((rule) => ruleInput(rule.id) === "code" && !off.has(rule.id));
  const found = suppress(
    rules.flatMap((rule) => ofRule(rule, facts)),
    settings?.suppressions ?? [],
    options.config?.today ?? "",
  );
  const { findings, notes } = options.inline
    ? applyDirectives(
        found,
        facts.directives,
        new Set(pack.rules.map((rule) => rule.id)),
        options.refuses,
      )
    : { findings: found, notes: [] };
  const fired = new Set(findings.map((one) => one.rule_id));
  const summaries = rules
    .filter((rule) => fired.has(rule.id))
    .map((rule): RuleSummary => ({
      id: rule.id,
      title: rule.title,
      status: rule.status,
      since: rule.since,
      rationale: rule.rationale,
      resolution: rule.resolution,
      component: rule.component,
      pack: packNameOf(pack, rule.id),
    }));
  return {
    report: {
      ...report,
      rules: [...report.rules, ...summaries].sort((a, b) => compareText(a.id, b.id)),
      findings: [...report.findings, ...findings].sort(compareFindings),
    },
    notes,
    ignored: options.inline ? 0 : facts.directives.length,
  };
}
