// Holds the rule pack to R3, R4 and R11, and the fixture manifest to the rules: every rule has a unique
// id and cites accepted sources read on a plausible date; no rule text uses a loaded word; every rule
// fires on the committed primary snapshot and on at least one manifest entry; finding ids are unique;
// the findings on each manifest entry equal the rule ids it lists; no control yields a tie other than
// the REST-exposure ties. The lists are data in `scripts/data/`; a change to a list is reviewed like
// the rules themselves.
import type { Finding } from "../../src/model/finding.ts";
import type { Rule, RulePack } from "../../src/model/rule.ts";
import {
  MANIFEST_OBJECT,
  subjectMatchesObject,
  type LocationObject,
} from "../lib/fixture-subjects.ts";
import { acceptedSource, READ_NOT_BEFORE } from "../lib/accepted-sources.ts";
import type { Problem } from "../lib/problem.ts";

export interface LoadedWords {
  words: string[];
}

export type ManifestEntry = Record<string, unknown>;

export interface RulesInput {
  pack: RulePack;
  /** The rule file each rule id is defined in, for naming it in a problem. */
  files: Record<string, string>;
  loaded: LoadedWords;
  /** The findings of the built-in pack over the committed primary snapshot. */
  findings: Finding[];
  entries: ManifestEntry[];
  manifestFile: string;
  /** Today, YYYY-MM-DD: a source cannot have been read later. */
  today: string;
}

const RULE = "rules";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NON_PORTABLE_EXEMPT_CATEGORY = "api-exposure";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

function validDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One case-insensitive, whole-word expression per listed word or phrase; spaces match any run of spaces. */
export function loadedWordPatterns(words: readonly string[]): Map<string, RegExp> {
  const edge = "[\\p{L}\\p{N}_]";
  return new Map(
    words.map((word) => [
      word,
      new RegExp(
        `(?<!${edge})${word.trim().split(/\s+/).map(escape).join("\\s+")}(?!${edge})`,
        "iu",
      ),
    ]),
  );
}

function checkRuleText(
  rules: readonly Rule[],
  input: RulesInput,
  add: (message: string, file: string | undefined) => void,
): void {
  const patterns = loadedWordPatterns(input.loaded.words);
  for (const rule of rules) {
    const file = input.files[rule.id];
    for (const field of ["title", "rationale", "resolution", "message"] as const) {
      for (const [word, pattern] of patterns) {
        if (pattern.test(rule[field])) {
          add(`rule ${rule.id}: the ${field} uses the loaded word '${word}' (R11)`, file);
        }
      }
    }
    for (const source of rule.sources) {
      if (!acceptedSource(source.url)) {
        add(
          `rule ${rule.id}: source '${source.url}' is not on an accepted host and path (R3)`,
          file,
        );
      }
      if (!validDate(source.read)) {
        add(`rule ${rule.id}: source read date '${source.read}' is not YYYY-MM-DD (R3)`, file);
      } else if (source.read > input.today) {
        add(`rule ${rule.id}: source read date ${source.read} is in the future (R3)`, file);
      } else if (source.read < READ_NOT_BEFORE) {
        add(
          `rule ${rule.id}: source read date ${source.read} is before ${READ_NOT_BEFORE} (R3)`,
          file,
        );
      }
    }
    if (rule.sources.length === 0) add(`rule ${rule.id}: cites no source (R3)`, file);
  }
}

/** The findings whose subject stands for one of the entry's location objects. */
function findingsOn(entry: ManifestEntry, findings: readonly Finding[]): Finding[] | null {
  const location = entry["location"];
  const objects = isRecord(location) ? location["database"] : undefined;
  if (!Array.isArray(objects)) return null;
  const list = objects.filter(isRecord) as LocationObject[];
  return findings.filter((finding) =>
    list.some((object) => subjectMatchesObject(finding.subject, object)),
  );
}

/** Checks each entry against its findings; returns the rule ids that fired on some entry. */
function checkEntries(
  input: RulesInput,
  add: (message: string, file: string | undefined) => void,
): Set<string> {
  const firedOnEntries = new Set<string>();
  const known = new Set(input.pack.rules.map((rule) => rule.id));
  for (const entry of input.entries) {
    const found = findingsOn(entry, input.findings);
    if (found === null) continue; // a code entry: the code scan checks it
    const id = String(entry["id"]);
    const expected = strings(entry["expected_rules"]);
    const fired = new Set(found.map((finding) => finding.rule_id));
    for (const ruleId of fired) firedOnEntries.add(ruleId);
    const pending = entry["pending"] === true;
    const here = (message: string) => {
      add(`entry ${id}: ${message}`, input.manifestFile);
    };

    for (const ruleId of expected) {
      if (!known.has(ruleId)) here(`expected_rules names '${ruleId}', which is not a rule`);
    }
    const unexpected = [...fired].filter((ruleId) => !expected.includes(ruleId)).sort();
    for (const ruleId of unexpected) here(`finding of rule ${ruleId} is not in expected_rules`);
    if (!pending) {
      for (const ruleId of expected.filter((ruleId) => !fired.has(ruleId))) {
        here(`expected rule ${ruleId} has no finding on the entry's objects`);
      }
      if (entry["kind"] === "tie" && expected.length === 0) here("a tie lists no rule");
    }
    if (entry["kind"] === "control") {
      const ties = found.filter(
        (finding) =>
          finding.severity !== "portable" && finding.category !== NON_PORTABLE_EXEMPT_CATEGORY,
      );
      for (const ruleId of new Set(ties.map((finding) => finding.rule_id))) {
        here(`a control has a tie from rule ${ruleId}`);
      }
    }
  }
  return firedOnEntries;
}

/** Every check; the caller supplies the loaded pack and the findings, and prints the problems. */
export function checkRules(input: RulesInput): Problem[] {
  const problems: Problem[] = [];
  const add = (message: string, file: string | undefined) =>
    problems.push({ rule: RULE, message, ...(file === undefined ? {} : { file }) });

  const seen = new Set<string>();
  for (const rule of input.pack.rules) {
    if (seen.has(rule.id)) add(`rule id ${rule.id} is defined twice`, input.files[rule.id]);
    seen.add(rule.id);
  }
  checkRuleText(input.pack.rules, input, add);

  const fired = new Set(input.findings.map((finding) => finding.rule_id));
  for (const rule of input.pack.rules) {
    if (!fired.has(rule.id)) {
      add(`rule ${rule.id} fires on no finding of the primary snapshot (R4)`, input.files[rule.id]);
    }
  }
  // A finding on a kind the manifest mapping leaves out could never be held to an entry.
  const unplaced = new Set<string>();
  for (const finding of input.findings) {
    if (MANIFEST_OBJECT[finding.subject.kind] !== null) continue;
    const key = `${finding.rule_id} ${finding.subject.kind}`;
    if (unplaced.has(key)) continue;
    unplaced.add(key);
    add(
      `rule ${finding.rule_id} has a finding on a subject of kind ${finding.subject.kind}, which scripts/lib/fixture-subjects.ts does not place`,
      input.files[finding.rule_id],
    );
  }

  const ids = new Map<string, string>();
  for (const finding of input.findings) {
    const held = ids.get(finding.id);
    if (held !== undefined) {
      add(`findings of rules ${held} and ${finding.rule_id} share the id ${finding.id}`, undefined);
    }
    ids.set(finding.id, finding.rule_id);
  }

  const firedOnEntries = checkEntries(input, add);
  for (const rule of input.pack.rules) {
    if (fired.has(rule.id) && !firedOnEntries.has(rule.id)) {
      add(`rule ${rule.id} fires on no manifest entry (R4)`, input.files[rule.id]);
    }
  }
  return problems;
}
