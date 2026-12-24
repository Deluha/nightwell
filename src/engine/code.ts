// The rules of the code, over what the scan found, and the inline directives that suppress their
// findings. What a finding says is a shape or a pattern of the pack and a place, never an argument or
// a literal (R9).
import { setImmediate } from "node:timers/promises";
import { leaves, listOf } from "./pack.ts";
import { configFindings, MAX_CONFIG_FINDINGS } from "./project-config.ts";
import { valueMatches } from "./match.ts";
import { capped, compareFindings, renderMessage } from "./run.ts";
import { isIdentifier, isPlainWord } from "./shown.ts";
import { suppress } from "./suppress.ts";
import type { Directive, LiteralPatterns } from "../codescan/facts.ts";
import type {
  CodeLiteral,
  DeclaringFile,
  EnvironmentName,
  FunctionDirectory,
  PackageImport,
} from "../codescan/scan.ts";
import type { ProjectConfig } from "../codescan/project-config.ts";
import type { FactoryCall, SdkCall, Segment } from "../codescan/track.ts";
import { Gaps } from "../codescan/walk.ts";
import { compareText } from "../model/canonical.ts";
import { REASON_PATTERN, type AnalysisConfig } from "../model/config.ts";
import {
  codeFindingId,
  type CodeSubjectKind,
  type Finding,
  type Subject,
} from "../model/finding.ts";
import { confidenceRank, type Confidence } from "../model/enumerations.ts";
import type { AuditReport, RuleSummary } from "../model/report.ts";
import {
  packNameOf,
  ruleInput,
  type ArgumentMatcher,
  type Matcher,
  type Rule,
  type RulePack,
  type UrlPattern,
  type ValueSpec,
} from "../model/rule.ts";

export type FileDirective = Directive & { file: string };

export interface CodeFacts {
  calls: readonly SdkCall[];
  factories: readonly FactoryCall[];
  imports: readonly PackageImport[];
  literals: readonly CodeLiteral[];
  environment: readonly EnvironmentName[];
  declared: readonly DeclaringFile[];
  directives: readonly FileDirective[];
  directories?: readonly FunctionDirectory[] | undefined;
  projectConfig?: Pick<ProjectConfig, "files"> | undefined;
}

export interface CodeOptions {
  config?: AnalysisConfig | undefined;
  /** Whether inline directives suppress. */
  inline: boolean;
  /**
   * True for text that may not be shown: a directive with such a reason suppresses nothing, and such
   * an environment name is told as `?`.
   */
  refuses: (reason: string) => boolean;
  /**
   * Asked before each call, literal or name a rule looks at and once after the last; it throws to
   * end a run that is cancelled or too long. Matching lets signals and timers run between calls, so
   * an abort is seen.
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

/** A file as a whole, for what it declares; its place is that of a declaration a rule takes. */
type FileSite = DeclaringFile & { line: number; column: number };

/** A function's directory: `file` is the one a finding names, `path` what a rule is asked about. */
type DirectorySite = FunctionDirectory & { line: number; column: number };

/**
 * What a rule is asked about: a call, an import, a literal, an environment name, a file or a
 * directory.
 */
type Site = Call | PackageImport | CodeLiteral | EnvironmentName | FileSite | DirectorySite;

const isFile = (site: Site): site is FileSite => "types" in site;
const isDirectory = (site: Site): site is DirectorySite => "path" in site;
const isImport = (site: Site): site is PackageImport => "typeOnly" in site;
const isLiteral = (site: Site): site is CodeLiteral => "hosts" in site;
const isName = (site: Site): site is EnvironmentName => "variable" in site;
const isCall = (site: Site): site is Call => "segments" in site;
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

const urlMatches = (url: UrlPattern, literal: CodeLiteral): boolean =>
  (url.host === undefined || literal.hosts.includes(url.host)) &&
  (url.path === undefined || literal.paths.includes(url.path));

const urlShape = ({ host = "", path = "" }: UrlPattern): string => host + path;

/** How sure one matcher is of a literal, and the pack's own pattern it found there. */
interface Reading {
  confidence: Confidence;
  call: string;
}

/**
 * The strongest of the leaves that hold for a literal, the first of equals: a path alone is
 * `probable`, what names a host, a prefix or a header is `certain`. A `not` finds nothing.
 */
function readingOf(matcher: Matcher, literal: CodeLiteral, ask: Ask): Reading | null {
  if ("not" in matcher || !holds(matcher, literal, 0, ask)) return null;
  if ("all" in matcher || "any" in matcher) {
    const children = "all" in matcher ? matcher.all : matcher.any;
    const rank = (one: Reading): number => confidenceRank(one.confidence);
    const readings = children.flatMap((child) => readingOf(child, literal, ask) ?? []);
    const best = readings.sort((a, b) => rank(a) - rank(b));
    return best[0] ?? null;
  }
  if ("url-literal" in matcher) {
    const url = matcher["url-literal"];
    const confidence = url.host === undefined ? "probable" : "certain";
    return { confidence, call: urlShape(url) };
  }
  if ("request-header" in matcher) {
    return { confidence: "certain", call: urlShape(matcher["request-header"].url) };
  }
  if ("literal-prefix" in matcher) {
    return { confidence: "certain", call: matcher["literal-prefix"] };
  }
  return null;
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
  if ("project-path" in matcher) {
    return ask(matcher["project-path"], isDirectory(site) ? site.path : site.file);
  }
  if (isDirectory(site)) return false;
  if (isFile(site)) {
    if (!("declares-type" in matcher)) return false;
    return site.types.some(({ name }) => ask(matcher["declares-type"], name));
  }
  if (isImport(site)) {
    return "imports-package" in matcher && valueMatches(matcher["imports-package"], site.package);
  }
  if (isName(site)) {
    return "environment-name" in matcher && ask(matcher["environment-name"], site.variable);
  }
  if (isLiteral(site)) {
    if ("url-literal" in matcher) return urlMatches(matcher["url-literal"], site);
    if ("request-header" in matcher) {
      const { name, url } = matcher["request-header"];
      return site.headers.includes(name.toLowerCase()) && urlMatches(url, site);
    }
    return "literal-prefix" in matcher && site.prefixes.includes(matcher["literal-prefix"]);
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
      const prior = !isCall(site) || isFactory(site) ? [] : (site.prior ?? []);
      const own = prior.findLast(({ call }) => matches(call))?.length ?? 0;
      answer = holds(rule.match, site, own, ask);
      known.set(site, answer);
    }
    return answer;
  };
  return matches;
}

const LITERAL_KINDS = ["url-literal", "request-header", "literal-prefix"];

/**
 * A rule of `project-path` alone looks at function directories; with another kind the path is that of
 * a file. A rule about environment names or about literals looks at those; a rule about imports at imports;
 * one that asks for factories alone or calls alone at those; any other at both kinds of call.
 */
function looksAt(rule: Rule, facts: CodeFacts): readonly Site[] {
  const kinds = new Set(leaves(rule.match).flatMap((leaf) => Object.keys(leaf)));
  if (kinds.size === 1 && kinds.has("project-path")) {
    return (facts.directories ?? []).map((one) => ({ ...one, line: 1, column: 1 }));
  }
  if (kinds.has("declares-type")) {
    return facts.declared.map((one) => ({ ...one, line: 1, column: 1 }));
  }
  if (kinds.has("environment-name")) return facts.environment;
  if (LITERAL_KINDS.some((kind) => kinds.has(kind))) return facts.literals;
  if (kinds.has("imports-package")) {
    const calls = [...kinds].some((kind) => kind.startsWith("sdk-"));
    return calls ? [...facts.imports, ...facts.calls, ...facts.factories] : facts.imports;
  }
  if (kinds.has("sdk-factory") && !kinds.has("sdk-call")) return facts.factories;
  if (kinds.has("sdk-call") && !kinds.has("sdk-factory")) return facts.calls;
  return [...facts.calls, ...facts.factories];
}

/** A value pattern as patterns of one value each. */
function singles(spec: ValueSpec): { value: string; spec: ValueSpec }[] {
  if ("exact" in spec)
    return listOf(spec.exact).map((value) => ({ value, spec: { exact: value } }));
  if ("prefix" in spec) {
    return listOf(spec.prefix).map((value) => ({ value, spec: { prefix: value } }));
  }
  return listOf(spec.glob).map((value) => ({ value, spec: { glob: value } }));
}

const typeSpecs = (matcher: Matcher): ValueSpec[] =>
  leaves(matcher).flatMap((leaf) => ("declares-type" in leaf ? [leaf["declares-type"]] : []));

/** Every host, path, prefix, header name and type name the pack's code rules look for in sources. */
export function literalPatterns(pack: RulePack): LiteralPatterns {
  const found = {
    hosts: new Set<string>(),
    paths: new Set<string>(),
    prefixes: new Set<string>(),
    headers: new Set<string>(),
  };
  const url = ({ host, path }: UrlPattern): void => {
    if (host !== undefined) found.hosts.add(host);
    if (path !== undefined) found.paths.add(path);
  };
  const rules = pack.rules.filter((rule) => ruleInput(rule.id) === "code");
  const types = new Map(
    rules
      .flatMap((rule) => typeSpecs(rule.match).flatMap(singles))
      .map(({ spec }) => [JSON.stringify(spec), spec]),
  );
  for (const leaf of rules.flatMap((rule) => leaves(rule.match))) {
    if ("url-literal" in leaf) url(leaf["url-literal"]);
    else if ("literal-prefix" in leaf) found.prefixes.add(leaf["literal-prefix"]);
    else if ("request-header" in leaf) {
      url(leaf["request-header"].url);
      found.headers.add(leaf["request-header"].name.toLowerCase());
    }
  }
  return {
    hosts: [...found.hosts],
    paths: [...found.paths],
    prefixes: [...found.prefixes],
    headers: [...found.headers],
    types: [...types.values()],
  };
}

/** What a finding says of a site: where it is, its shape and how it is known. */
interface Shape {
  kind: CodeSubjectKind;
  symbol: string | null;
  call: string;
  confidence: Confidence;
  source: Finding["evidence"]["fact_source"];
  target: Finding["target"];
  /** Where the finding stands, when the site as a whole has no one place. */
  at?: { line: number; column: number };
}

/**
 * What a rule says of a file: its own patterns that take a type declared there, sorted, and the first
 * such declaration. No name of the file is kept (R9). Null when no pattern takes one, as under `not`.
 */
function fileShape(rule: Rule, site: FileSite): Shape | null {
  const taken = typeSpecs(rule.match)
    .flatMap(singles)
    .flatMap(({ value, spec }) => {
      const types = site.types.filter(({ name }) => valueMatches(spec, name));
      return types.map(({ line, column }) => ({ value, line, column }));
    });
  taken.sort((a, b) => a.line - b.line || a.column - b.column);
  const [first] = taken;
  if (first === undefined) return null;
  const call = [...new Set(taken.map(({ value }) => value))].sort(compareText).join(", ");
  return {
    kind: "source-file",
    symbol: null,
    call,
    confidence: "certain",
    source: "data-flow",
    target: "static",
    at: { line: first.line, column: first.column },
  };
}

/** The directory's name, filtered as other text of a project is (R9). */
function directoryShape({ path }: DirectorySite, refuses: CodeOptions["refuses"]): Shape {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return {
    kind: "edge-function",
    symbol: null,
    call: isPlainWord(name, refuses) ? name : "?",
    confidence: "certain",
    source: "framework-convention",
    target: "static",
  };
}

/** An environment name that is no identifier or may not be shown is told as `?` (R9). */
function shapeOf(
  rule: Rule,
  site: Exclude<Site, FileSite | DirectorySite>,
  ask: Ask,
  refuses: CodeOptions["refuses"],
): Shape {
  const fixed = { symbol: null, confidence: "certain", target: "static" } as const;
  // An import statement is read as it stands.
  if (isImport(site)) {
    return { ...fixed, kind: "code-import", call: site.package, source: "data-flow" };
  }
  const { symbol } = site;
  if (isName(site)) {
    const shown = isIdentifier(site.variable) && !refuses(site.variable);
    const call = shown ? site.variable : "?";
    return { ...fixed, symbol, call, kind: "environment-name", source: "literal" };
  }
  if (isLiteral(site)) {
    // A site that matched has a reading: a rule of literals holds by one of its leaves.
    const reading = readingOf(rule.match, site, ask) ?? { confidence: "probable", call: "?" };
    return { ...fixed, ...reading, symbol, kind: "code-literal", source: "literal" };
  }
  const { call, confidence, source } = site;
  return { kind: "code-call", symbol, call, confidence, source, target: site.target ?? "static" };
}

function finding(rule: Rule, site: Site, shape: Shape, ordinal: number): Finding {
  const { kind, symbol, call } = shape;
  const { file } = site;
  const { line, column } = shape.at ?? site;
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
    confidence: capped(shape.confidence, rule.confidence),
    tie_kind: rule.tie_kind,
    target: shape.target,
    subject,
    location: { input: "code", file, line, column, symbol },
    evidence: { fact_source: shape.source, matched: call, path: [] },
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
  options: CodeOptions,
  breathe: () => Promise<void>,
): Promise<Finding[]> {
  const matches = matcherOf(rule, ask, options.check);
  const matched: Site[] = [];
  for (const site of looksAt(rule, facts)) {
    await breathe();
    if (matches(site)) matched.push(site);
  }
  matched.sort((a, b) => compareText(a.file, b.file) || a.line - b.line || a.column - b.column);
  const seen = new Map<string, number>();
  return matched.flatMap((site) => {
    const shape = isDirectory(site)
      ? directoryShape(site, options.refuses)
      : isFile(site)
        ? fileShape(rule, site)
        : shapeOf(rule, site, ask, options.refuses);
    if (shape === null) return [];
    const { symbol, call } = shape;
    const key = JSON.stringify([site.file, symbol, call]);
    const ordinal = (seen.get(key) ?? 0) + 1;
    seen.set(key, ordinal);
    return finding(rule, site, shape, ordinal);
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

/**
 * The report with the findings of the code and configuration rules, and what became of the inline
 * directives. Configuration findings over the cap leave a gap and the input incomplete.
 */
export async function joinCode(
  report: AuditReport,
  pack: RulePack,
  facts: CodeFacts,
  options: CodeOptions,
): Promise<{ report: AuditReport; notes: DirectiveNote[]; ignored: number }> {
  const settings = options.config?.config;
  const off = new Set((settings?.rules_off ?? []).map((entry) => entry.rule));
  const rules = pack.rules.filter((rule) => ruleInput(rule.id) !== "db" && !off.has(rule.id));
  const ask = answers();
  const breathe = breather();
  const matched: Finding[][] = [];
  const gaps = new Gaps();
  for (const rule of rules) {
    if (ruleInput(rule.id) === "code") {
      matched.push(await ofRule(rule, facts, ask, options, breathe));
      continue;
    }
    await breathe();
    const files = facts.projectConfig?.files ?? [];
    const made = configFindings(rule, files, options.refuses, options.check, MAX_CONFIG_FINDINGS);
    matched.push(made.findings);
    if (made.over) {
      const reason = `more than ${MAX_CONFIG_FINDINGS} findings of one configuration rule; the rest are left out`;
      gaps.add("project-config", "limit-exceeded", reason);
    }
  }
  // A turn of the event loop, so that an abort during the last stretch of matching is seen.
  await setImmediate();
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
  const left = gaps.entries();
  return {
    report: {
      ...report,
      ...(left.length === 0
        ? {}
        : {
            inputs: { ...report.inputs, "project-config": "incomplete" },
            coverage: [...report.coverage, ...left],
          }),
      rules: [...report.rules, ...summaries].sort((a, b) => compareText(a.id, b.id)),
      findings: [...report.findings, ...findings].sort(compareFindings),
    },
    notes,
    ignored: options.inline ? 0 : facts.directives.length,
  };
}
