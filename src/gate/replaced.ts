// The entries of a baseline each finding answers: under its own id, and under the id it would have had
// under each rule the pack's changelog retired in favour of its own.
import type { BaselineFinding } from "../model/baseline.ts";
import { compareText } from "../model/canonical.ts";
import {
  codeFindingId,
  configFindingId,
  findingId,
  type CodeSubjectKind,
  type Finding,
} from "../model/finding.ts";
import type { RulePack } from "../model/rule.ts";

/**
 * The rules of the pack that now do what a rule did: itself while the pack has it, else those the
 * changelog replaced it by, through every later replacement. A rule replaced by nothing has none.
 */
export function successorsOf(pack: RulePack): (id: string) => readonly string[] {
  const present = new Set(pack.rules.map((rule) => rule.id));
  const replacedBy = new Map<string, string[]>();
  for (const { retired } of pack.manifest.changelog) {
    for (const entry of retired) {
      replacedBy.set(entry.id, [...(replacedBy.get(entry.id) ?? []), ...entry.replaced_by]);
    }
  }
  const known = new Map<string, string[]>();
  return (id) => {
    let found = known.get(id);
    if (found !== undefined) return found;
    found = [];
    // The set holds what was looked at, so a cycle of replacements ends.
    const seen = new Set<string>([id]);
    for (const next of seen) {
      if (present.has(next)) found.push(next);
      else for (const other of replacedBy.get(next) ?? []) seen.add(other);
    }
    known.set(id, found);
    return found;
  };
}

/** The id the finding has under another rule, at the same place. */
function idUnder(ruleId: string, finding: Finding, ordinal: number): string {
  const { location, subject } = finding;
  if (location.input === "database") return findingId(ruleId, subject);
  if (location.input === "project-config") {
    return configFindingId(ruleId, location.file, location.key);
  }
  const call = { file: location.file, symbol: location.symbol, call: subject.name };
  return codeFindingId(ruleId, call, ordinal, subject.kind as CodeSubjectKind);
}

/** The order ordinals are counted in; two findings at one position are interchangeable. */
function inSourceOrder(a: Finding, b: Finding): number {
  const position = ({ location }: Finding): [number, number] =>
    location.input === "code" ? [location.line, location.column] : [0, 0];
  const [line, column] = position(a);
  const [otherLine, otherColumn] = position(b);
  return (
    line - otherLine ||
    column - otherColumn ||
    compareText(a.rule_id, b.rule_id) ||
    compareText(a.id, b.id)
  );
}

/**
 * Each finding with the ordinal it has among all of these at its place (file, symbol and call): what
 * a rule they replaced would have counted. A finding outside the code has no ordinal, and gets 1.
 */
function numbered(findings: readonly Finding[]): [Finding, number][] {
  const places = new Map<string, number>();
  return [...findings].sort(inSourceOrder).map((finding) => {
    const { location, subject } = finding;
    if (location.input !== "code") return [finding, 1];
    const key = JSON.stringify([location.file, location.symbol, subject.name]);
    const ordinal = (places.get(key) ?? 0) + 1;
    places.set(key, ordinal);
    return [finding, ordinal];
  });
}

export interface Answered {
  /** The entry of the finding's own id. */
  own: BaselineFinding | undefined;
  /** The entries of retired rules at the same place. */
  replaced: readonly BaselineFinding[];
}

export function answeredEntries(
  pack: RulePack,
  entries: readonly BaselineFinding[],
  findings: readonly Finding[],
): (finding: Finding) => Answered {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const present = new Set(pack.rules.map((rule) => rule.id));
  const successors = successorsOf(pack);
  const byRule = new Map<string, Finding[]>();
  for (const finding of findings) {
    const group = byRule.get(finding.rule_id);
    if (group === undefined) byRule.set(finding.rule_id, [finding]);
    else group.push(finding);
  }
  const replaced = new Map<string, BaselineFinding[]>();
  for (const old of new Set(entries.map((entry) => entry.rule_id))) {
    if (present.has(old)) continue;
    const successing = successors(old).flatMap((id) => byRule.get(id) ?? []);
    for (const [finding, ordinal] of numbered(successing)) {
      const entry = byId.get(idUnder(old, finding, ordinal));
      if (entry?.rule_id !== old) continue;
      const held = replaced.get(finding.id);
      if (held === undefined) replaced.set(finding.id, [entry]);
      else held.push(entry);
    }
  }
  return (finding) => ({ own: byId.get(finding.id), replaced: replaced.get(finding.id) ?? [] });
}
