// The rules of the code, over the calls the scan followed, and the inline directives that suppress
// their findings. What a finding says of a call is its shape and place, never an argument (R9).
import { setImmediate } from "node:timers/promises";
import { leaves } from "./pack.ts";
import { valueMatches } from "./match.ts";
import { capped, compareFindings, renderMessage } from "./run.ts";
import { suppress } from "./suppress.ts";
import type { Directive } from "../codescan/facts.ts";
import type { PackageImport } from "../codescan/scan.ts";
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
  type ValueSpec,
} from "../model/rule.ts";

export type FileDirective = Directive & { file: string };

export interface CodeFacts {
  calls: readonly SdkCall[];
  factories: readonly FactoryCall[];
  imports: readonly PackageImport[];
  directives: readonly FileDirective[];
}

export interface CodeOptions {
  config?: AnalysisConfig | undefined;
  /** Whether inline directives suppress. */
  inline: boolean;
  /** True for a reason that may not be shown; its directive then suppresses nothing. */
  refuses: (reason: string) => boolean;
  /**
   * Asked before each call a rule looks at and once after the last; it throws to end a run that is
   * cancelled or too long. Matching lets signals and timers run between calls, so an abort is seen.
   */
  check?: (() => void) | undefined;
}

/** A directive that did not do what it says. */
export interface DirectiveNote {
  file: string;
  line: number;
  why: "no-reason" | "unknown-rule" | "unused";
}

type Call = SdkCall | FactoryCall;

/** What a rule is asked about: a call, or an import of a package. */
type Site = Call | PackageImport;

const isImport = (site: Site): site is PackageImport => "typeOnly" in site;
const isFactory = (call: Call): call is FactoryCall => "package" in call;

/**
 * Each `*` of a pattern, never its first part, stands for one or more members. The runs of names
 * between them are placed from the left, each as early as it fits, so nothing is tried twice.
 */
function pathMatches(pattern: string, segments: readonly Segment[]): boolean {
  let run: string[] = [];
  const runs = [run];
  for (const part of pattern.split(".")) {
    if (part === "*") runs.push((run = []));
    else run.push(part);
  }
  const fits = (names: readonly string[], at: number): boolean =>
    names.every((name, index) => segments[at + index]?.name === name);
  const [first = [], ...rest] = runs;
  const last = rest.pop();
  if (!fits(first, 0)) return false;
  if (last === undefined) return segments.length === first.length;
  let end = first.length;
  for (const names of rest) {
    let at = end + 1;
    while (at + names.length <= segments.length && !fits(names, at)) at++;
    if (at + names.length > segments.length) return false;
    end = at + names.length;
  }
  const at = segments.length - last.length;
  return at > end && fits(last, at);
}

/** How many answers of a run are remembered. */
const MAX_ANSWERS = 100_000;

/** Whether a value pattern takes a text, asked once for each pattern and distinct text of a run. */
type Ask = (spec: ValueSpec, text: string) => boolean;

/** Holds the answers of one run, as many calls can pass the same long literal to many rules. */
function answers(): Ask {
  const known = new Map<ValueSpec, Map<string, boolean>>();
  let held = 0;
  return (spec, text) => {
    const of = known.get(spec) ?? new Map<string, boolean>();
    known.set(spec, of);
    let answer = of.get(text);
    if (answer === undefined) {
      answer = valueMatches(spec, text);
      if (held < MAX_ANSWERS) {
        of.set(text, answer);
        held++;
      }
    }
    return answer;
  };
}

function argumentMatches(matcher: ArgumentMatcher, chain: readonly Segment[], ask: Ask): boolean {
  const { member } = matcher;
  const segments = member === undefined ? chain : chain.filter(({ name }) => name === member);
  const passes = (text: string | null): boolean =>
    "present" in matcher || (text !== null && ask(matcher.value, text));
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

/**
 * `own` is the first segment of the site whose arguments are its own to report. A `not` asks over the
 * whole chain: what an earlier call passed still holds for this one.
 */
function holds(matcher: Matcher, site: Site, own: number, ask: Ask): boolean {
  const child = (one: Matcher): boolean => holds(one, site, own, ask);
  if ("all" in matcher) return matcher.all.every(child);
  if ("any" in matcher) return matcher.any.some(child);
  if ("not" in matcher) return !holds(matcher.not, site, 0, ask);
  if (isImport(site)) {
    return "imports-package" in matcher && valueMatches(matcher["imports-package"], site.package);
  }
  const call = site;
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
  return (
    "sdk-argument" in matcher &&
    argumentMatches(matcher["sdk-argument"], call.segments.slice(own), ask)
  );
}

/**
 * The sites a rule matches. The arguments of a kept value are read once: not again on a later call
 * when the same rule matched the call that made it.
 */
function matcherOf(rule: Rule, ask: Ask, check: CodeOptions["check"]): (site: Site) => boolean {
  const known = new Map<Site, boolean>();
  const matches = (site: Site): boolean => {
    let answer = known.get(site);
    if (answer === undefined) {
      check?.();
      const prior = isImport(site) || isFactory(site) ? [] : (site.prior ?? []);
      const own = prior.findLast(({ call }) => matches(call))?.length ?? 0;
      answer = holds(rule.match, site, own, ask);
      known.set(site, answer);
    }
    return answer;
  };
  return matches;
}

/**
 * A rule about imports looks at imports; one that asks for factories alone or calls alone at those;
 * any other at both kinds of call.
 */
function looksAt(rule: Rule, facts: CodeFacts): readonly Site[] {
  const kinds = new Set(leaves(rule.match).flatMap((leaf) => Object.keys(leaf)));
  if (kinds.has("imports-package")) {
    const calls = [...kinds].some((kind) => kind.startsWith("sdk-"));
    return calls ? [...facts.imports, ...facts.calls, ...facts.factories] : facts.imports;
  }
  if (kinds.has("sdk-factory") && !kinds.has("sdk-call")) return facts.factories;
  if (kinds.has("sdk-call") && !kinds.has("sdk-factory")) return facts.calls;
  return [...facts.calls, ...facts.factories];
}

/** The place and shape of a site: an import is at module level and its shape is the package. */
function shapeOf(site: Site): { symbol: string | null; call: string } {
  return isImport(site) ? { symbol: null, call: site.package } : site;
}

function finding(rule: Rule, site: Site, ordinal: number): Finding {
  const kind = isImport(site) ? "code-import" : "code-call";
  const { symbol, call } = shapeOf(site);
  const { file, line, column } = site;
  const subject: Subject = {
    kind,
    schema: null,
    name: call,
    signature: null,
    parent: file,
  };
  return {
    id: codeFindingId(rule.id, { file, symbol, call }, ordinal, kind),
    rule_id: rule.id,
    area: rule.area,
    category: rule.category,
    severity: rule.severity,
    // An import statement is read as it stands.
    confidence: capped(isImport(site) ? "certain" : site.confidence, rule.confidence),
    tie_kind: rule.tie_kind,
    target: isImport(site) ? "static" : (site.target ?? "static"),
    subject,
    location: { input: "code", file, line, column, symbol },
    evidence: {
      fact_source: isImport(site) ? "data-flow" : site.source,
      matched: call,
      path: [],
    },
    message: renderMessage(rule.message, subject, call),
    sources: rule.sources,
  };
}

/** How long matching runs before it lets signals and timers run. */
const YIELD_MS = 50;

/** Lets a turn of the event loop pass when the last one is long enough ago. */
function breather(): () => Promise<void> {
  let next = performance.now() + YIELD_MS;
  return async () => {
    if (performance.now() < next) return;
    await setImmediate();
    next = performance.now() + YIELD_MS;
  };
}

async function ofRule(
  rule: Rule,
  facts: CodeFacts,
  ask: Ask,
  check: CodeOptions["check"],
  breathe: () => Promise<void>,
): Promise<Finding[]> {
  const matches = matcherOf(rule, ask, check);
  const matched: Site[] = [];
  for (const site of looksAt(rule, facts)) {
    await breathe();
    if (matches(site)) matched.push(site);
  }
  matched.sort((a, b) => compareText(a.file, b.file) || a.line - b.line || a.column - b.column);
  const seen = new Map<string, number>();
  return matched.map((site) => {
    const { symbol, call } = shapeOf(site);
    const key = JSON.stringify([site.file, symbol, call]);
    const ordinal = (seen.get(key) ?? 0) + 1;
    seen.set(key, ordinal);
    return finding(rule, site, ordinal);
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
export async function joinCode(
  report: AuditReport,
  pack: RulePack,
  facts: CodeFacts,
  options: CodeOptions,
): Promise<{ report: AuditReport; notes: DirectiveNote[]; ignored: number }> {
  const settings = options.config?.config;
  const off = new Set((settings?.rules_off ?? []).map((entry) => entry.rule));
  const rules = pack.rules.filter((rule) => ruleInput(rule.id) === "code" && !off.has(rule.id));
  const ask = answers();
  const breathe = breather();
  const matched: Finding[][] = [];
  for (const rule of rules) {
    matched.push(await ofRule(rule, facts, ask, options.check, breathe));
  }
  options.check?.();
  const found = suppress(matched.flat(), settings?.suppressions ?? [], options.config?.today ?? "");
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
