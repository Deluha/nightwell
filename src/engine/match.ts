import {
  confidenceRank,
  CONFIDENCES,
  FACT_SOURCES,
  TARGETS,
  type Confidence,
  type Target,
} from "../model/enumerations.ts";
import type { Fact, FactKind } from "../model/facts.ts";
import type { Subject } from "../model/finding.ts";
import type { Matcher, ValueSpec } from "../model/rule.ts";

/** What a matcher is evaluated against: one subject, or the database as a whole. */
export interface MatchInput {
  subject: Subject | null;
  facts: Fact[];
  exposed: boolean;
}

export interface Match {
  confidence: Confidence;
  target: Target;
  /** The fact that carries the match; null when the subject itself was tested. */
  evidence: Fact | null;
}

const CERTAIN_STATIC: Match = { confidence: "certain", target: "static", evidence: null };

function oneOrMore(value: string | string[]): string[] {
  return typeof value === "string" ? [value] : value;
}

/** A pattern without `?` is its literal runs in order, each found by the engine's own search. */
function runsMatch(runs: readonly string[], value: string): boolean {
  const [first = "", ...rest] = runs;
  const last = rest.pop();
  if (last === undefined) return value === first;
  if (!value.startsWith(first)) return false;
  let at = first.length;
  for (const run of rest) {
    const found = value.indexOf(run, at);
    if (found < 0) return false;
    at = found + run.length;
  }
  return value.length - last.length >= at && value.endsWith(last);
}

/** Half a surrogate pair, which a search of the text would find inside a whole character. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/** `*` is any run of characters and `?` is one character; nothing else is special. */
export function globMatches(glob: string, value: string): boolean {
  // Far faster than a walk over the characters, which only `?` and a lone surrogate need.
  if (!glob.includes("?") && !LONE_SURROGATE.test(glob)) return runsMatch(glob.split("*"), value);
  const pattern = Array.from(glob);
  const text = Array.from(value);
  let p = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    const char = pattern[p];
    if (char === "*") {
      star = p++;
      resume = t;
    } else if (p < pattern.length && (char === "?" || char === text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++resume;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

export function valueMatches(spec: ValueSpec, value: string): boolean {
  if ("exact" in spec) return oneOrMore(spec.exact).includes(value);
  if ("prefix" in spec) return oneOrMore(spec.prefix).some((prefix) => value.startsWith(prefix));
  return oneOrMore(spec.glob).some((glob) => globMatches(glob, value));
}

// Lower is stronger: confidence, then static before dynamic, then the more direct source.
function strength(match: Match): [number, number, number] {
  return [
    confidenceRank(match.confidence),
    TARGETS.indexOf(match.target),
    match.evidence === null ? 0 : FACT_SOURCES.indexOf(match.evidence.source),
  ];
}

function stronger(a: Match, b: Match): boolean {
  const left = strength(a);
  const right = strength(b);
  for (let i = 0; i < left.length; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

function strongest(matches: Match[]): Match | null {
  let best: Match | null = null;
  for (const match of matches) if (best === null || stronger(match, best)) best = match;
  return best;
}

function fromFact(fact: Fact): Match {
  return { confidence: fact.confidence, target: fact.target, evidence: fact };
}

function factMatches(
  input: MatchInput,
  kind: FactKind,
  test: (value: string) => boolean,
): Match | null {
  return strongest(
    input.facts.filter((fact) => fact.kind === kind && test(fact.value)).map(fromFact),
  );
}

function all(children: Match[]): Match {
  const weakest = Math.max(...children.map((child) => confidenceRank(child.confidence)));
  const tied = children.filter((child) => confidenceRank(child.confidence) === weakest);
  const targets = children.map((child) => child.target);
  return {
    confidence: CONFIDENCES[weakest] ?? "possible",
    target: targets.includes("dynamic")
      ? "dynamic"
      : targets.includes("unknown")
        ? "unknown"
        : "static",
    evidence: tied.find((child) => child.evidence !== null)?.evidence ?? null,
  };
}

/** The match of a matcher against a target, or null when it does not match. */
export function evaluate(matcher: Matcher, input: MatchInput): Match | null {
  if ("all" in matcher) {
    const children: Match[] = [];
    for (const child of matcher.all) {
      const match = evaluate(child, input);
      if (match === null) return null;
      children.push(match);
    }
    return all(children);
  }
  if ("any" in matcher) {
    return strongest(
      matcher.any.flatMap((child) => {
        const match = evaluate(child, input);
        return match === null ? [] : [match];
      }),
    );
  }
  if ("not" in matcher) return evaluate(matcher.not, input) === null ? CERTAIN_STATIC : null;
  if ("subject-kind" in matcher) {
    return input.subject !== null && matcher["subject-kind"].includes(input.subject.kind)
      ? CERTAIN_STATIC
      : null;
  }
  if ("exposed-schema" in matcher) {
    return input.exposed === matcher["exposed-schema"] ? CERTAIN_STATIC : null;
  }
  if ("privilege" in matcher) {
    const { role, privilege } = matcher.privilege;
    return factMatches(input, "privilege", (value) => {
      const colon = value.lastIndexOf(":");
      return (
        colon >= 0 &&
        privilege.includes(value.slice(colon + 1)) &&
        valueMatches(role, value.slice(0, colon))
      );
    });
  }
  const [kind] = Object.keys(matcher) as FactKind[];
  const spec = (matcher as Record<string, ValueSpec>)[kind ?? ""];
  if (kind === undefined || spec === undefined) return null;
  return factMatches(input, kind, (value) => valueMatches(spec, value));
}

/**
 * Each `*` of a pattern, never its first part, stands for one or more members. The runs of names
 * between them are placed from the left, each as early as it fits, so nothing is tried twice.
 */
export function pathMatches(pattern: string, segments: readonly { name: string }[]): boolean {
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
