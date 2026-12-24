// Holds the rule pack to R3, R4 and R11, and the fixture manifest to the rules: every rule has a unique
// id and cites accepted sources read on a plausible date; no rule text uses a loaded word; every rule
// fires on the committed primary snapshot and on at least one manifest entry; finding ids are unique
// in each snapshot; every self-hosted override is held to the same source and loaded-word checks; the
// findings on each manifest entry (over its `postgres_major` variant, else the primary) equal the
// rule ids it lists; no control yields a tie other than the REST-exposure ties. The fixture's code is
// held the same way: a finding belongs to an entry by file, symbol and, where given, call; a tie
// belongs to exactly one entry; an `expected_gap` is a gap the scan reports; two scans are identical.
// The lists are data in `scripts/data/`; a change to a list is reviewed like the rules themselves.
import { PRIMARY_MAJOR } from "../../tests/snapshots/paths.ts";
import type { Finding, SourceRef } from "../../src/model/finding.ts";
import type { Rule, RulePack } from "../../src/model/rule.ts";
import {
  MANIFEST_OBJECT,
  subjectMatchesObject,
  type LocationObject,
} from "../lib/fixture-subjects.ts";
import { acceptedSource, READ_NOT_BEFORE } from "../lib/accepted-sources.ts";
import type { Problem } from "../lib/problem.ts";
import {
  FIXTURE_DIR,
  type CodeFinding,
  type CodeFindings,
  type SnapshotFindings,
} from "../lib/variants.ts";

export interface LoadedWords {
  words: string[];
}

export type ManifestEntry = Record<string, unknown>;

export interface RulesInput {
  pack: RulePack;
  /** The rule file each rule id is defined in, for naming it in a problem. */
  files: Record<string, string>;
  loaded: LoadedWords;
  /** The findings over each committed snapshot variant; an entry with `postgres_major` is held to its variant, else to the primary's. */
  variants: SnapshotFindings[];
  /** Two scans of the fixture's code, which must be identical. */
  code: [CodeFindings, CodeFindings];
  entries: ManifestEntry[];
  manifestFile: string;
  /** The pack manifest as text, comments included: every URL in it is held to the accepted sources. */
  packManifest: { file: string; text: string };
  /** The pack's code scan data as text, held to the accepted sources as the manifest is. */
  codePack: { file: string; text: string };
  /** Today, YYYY-MM-DD: a source cannot have been read later. */
  today: string;
}

/** The variant of the primary snapshot. */
export function primaryVariant(input: Pick<RulesInput, "variants">): SnapshotFindings {
  const primary = input.variants.find((variant) => variant.major === PRIMARY_MAJOR);
  if (primary === undefined) throw new Error(`no snapshot variant for postgres ${PRIMARY_MAJOR}`);
  return primary;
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

/** The R11 and R3 checks of one text-bearing item: a rule, or a rule's self-hosted override. */
function checkItem(
  label: string,
  item: { sources: SourceRef[] },
  texts: Readonly<Record<string, string | undefined>>,
  patterns: Map<string, RegExp>,
  today: string,
  add: (message: string, file: string | undefined) => void,
  file: string | undefined,
): void {
  for (const [field, text] of Object.entries(texts)) {
    if (text === undefined) continue;
    for (const [word, pattern] of patterns) {
      if (pattern.test(text)) {
        add(`${label}: the ${field} uses the loaded word '${word}' (R11)`, file);
      }
    }
  }
  for (const source of item.sources) {
    if (!acceptedSource(source.url)) {
      add(`${label}: source '${source.url}' is not on an accepted host and path (R3)`, file);
    }
    if (!validDate(source.read)) {
      add(`${label}: source read date '${source.read}' is not YYYY-MM-DD (R3)`, file);
    } else if (source.read > today) {
      add(`${label}: source read date ${source.read} is in the future (R3)`, file);
    } else if (source.read < READ_NOT_BEFORE) {
      add(`${label}: source read date ${source.read} is before ${READ_NOT_BEFORE} (R3)`, file);
    }
  }
  if (item.sources.length === 0) add(`${label}: cites no source (R3)`, file);
}

function checkRuleText(
  rules: readonly Rule[],
  input: RulesInput,
  add: (message: string, file: string | undefined) => void,
): void {
  const patterns = loadedWordPatterns(input.loaded.words);
  for (const rule of rules) {
    const file = input.files[rule.id];
    const { title, rationale, resolution, message } = rule;
    checkItem(
      `rule ${rule.id}`,
      rule,
      { title, rationale, resolution, message },
      patterns,
      input.today,
      add,
      file,
    );
    const override = rule.self_hosted;
    if (override !== undefined) {
      const label = `rule ${rule.id} self_hosted`;
      const texts = {
        rationale: override.rationale,
        resolution: override.resolution,
        message: override.message,
      };
      checkItem(label, override, texts, patterns, input.today, add, file);
    }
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

const isTie = (finding: Finding): boolean =>
  finding.severity !== "portable" && finding.category !== NON_PORTABLE_EXEMPT_CATEGORY;

/** The file of a code entry, or null for an entry that names database objects or nothing. */
function codeFile(entry: ManifestEntry): string | null {
  const location = entry["location"];
  if (!isRecord(location) || location["database"] !== undefined) return null;
  return typeof location["file"] === "string" ? location["file"] : null;
}

/** Where a finding of the project's files is; a configuration finding has no symbol and no line. */
function placeOf({ location }: Finding): { file: string; symbol: string | null; line?: number } {
  if (location.input === "code") return location;
  if (location.input === "project-config") return { file: location.file, symbol: null };
  throw new Error("a database finding has no place in a file");
}

/** The findings at the entry's place: its file, its symbol (none is module level) and its call. */
function codeFindingsOn(entry: ManifestEntry, findings: readonly CodeFinding[]): CodeFinding[] {
  const location = entry["location"] as Record<string, unknown>;
  const symbol = location["symbol"] ?? null;
  const call = location["call"];
  return findings.filter(
    (finding) =>
      `${FIXTURE_DIR}/${placeOf(finding).file}` === location["file"] &&
      placeOf(finding).symbol === symbol &&
      (call === undefined || finding.evidence.matched === call),
  );
}

/**
 * The portable findings a control expects from its file as a whole: an import stands at module level,
 * whatever symbol the entry is about.
 */
function moduleFindingsFor(entry: ManifestEntry, findings: readonly CodeFinding[]): CodeFinding[] {
  if (entry["kind"] !== "control") return [];
  const file = codeFile(entry);
  const expected = strings(entry["expected_rules"]);
  const call = (entry["location"] as Record<string, unknown>)["call"];
  return findings.filter(
    (finding) =>
      !isTie(finding) &&
      (call === undefined || finding.evidence.matched === call) &&
      placeOf(finding).symbol === null &&
      `${FIXTURE_DIR}/${placeOf(finding).file}` === file &&
      expected.includes(finding.rule_id),
  );
}

/** A tie on the fixture's code is held to one entry, so none goes unchecked or counts twice. */
function checkOwners(
  input: RulesInput,
  add: (message: string, file: string | undefined) => void,
): void {
  const owners = new Map<CodeFinding, string[]>();
  for (const entry of input.entries.filter((entry) => codeFile(entry) !== null)) {
    for (const finding of codeFindingsOn(entry, input.code[0].findings)) {
      owners.set(finding, [...(owners.get(finding) ?? []), String(entry["id"])]);
    }
  }
  for (const finding of input.code[0].findings.filter(isTie)) {
    const ids = owners.get(finding) ?? [];
    if (ids.length === 1) continue;
    const { file, line } = placeOf(finding);
    const at = line === undefined ? finding.evidence.matched : String(line);
    const what = `finding of rule ${finding.rule_id} at ${FIXTURE_DIR}/${file}:${at}`;
    add(
      ids.length === 0
        ? `${what} belongs to no entry`
        : `${what} belongs to more than one entry: ${ids.join(", ")}`,
      input.manifestFile,
    );
  }
}

/**
 * What is wrong with an entry's `expected_gap`: it stands for a file that is not read, so it names
 * the entry's own file, the scan reports a gap of that query, status and whole path, and nothing is
 * found in the file.
 */
function gapProblems(entry: ManifestEntry, scan: CodeFindings): string[] {
  const expected = entry["expected_gap"];
  if (expected === undefined) return [];
  const own = codeFile(entry);
  if (!isRecord(expected) || own === null || expected["file"] !== own) {
    return ["expected_gap does not name the entry's file"];
  }
  const file = own.slice(FIXTURE_DIR.length + 1);
  const problems: string[] = [];
  const reported = scan.gaps.some(
    (gap) =>
      gap.query === expected["query"] &&
      gap.status === expected["status"] &&
      (gap.detail ?? "").endsWith(`: ${file}`),
  );
  if (!reported) problems.push("the scan reports no gap that matches expected_gap");
  if (scan.findings.some((finding) => placeOf(finding).file === file)) {
    problems.push("expected_gap names a file that has a code finding");
  }
  return problems;
}

/**
 * What is wrong with an entry's `reaches`: some finding at the entry's place carries the object, and
 * none there carries another.
 */
function reachProblems(entry: ManifestEntry, scan: CodeFindings): string[] {
  const expected = entry["reaches"];
  if (codeFile(entry) === null) {
    return expected === undefined ? [] : ["reaches is on no code entry"];
  }
  const reached = codeFindingsOn(entry, scan.findings).flatMap(({ reaches }) => reaches ?? []);
  if (expected === undefined) {
    return reached.length === 0
      ? []
      : ["the findings on the entry reach an object, reaches is missing"];
  }
  if (!isRecord(expected)) return ["reaches is not a mapping"];
  const object = expected as LocationObject;
  return reached.length > 0 && reached.every((one) => subjectMatchesObject(one, object))
    ? []
    : ["the findings on the entry do not reach what reaches names"];
}

/** Checks each entry against its findings; returns the rule ids that fired on some entry. */
function checkEntries(
  input: RulesInput,
  add: (message: string, file: string | undefined) => void,
): Set<string> {
  const firedOnEntries = new Set<string>();
  const known = new Set(input.pack.rules.map((rule) => rule.id));
  for (const entry of input.entries) {
    const id = String(entry["id"]);
    const raw = entry["postgres_major"];
    if (raw !== undefined && !Number.isInteger(raw)) {
      add(`entry ${id}: postgres_major is not an integer`, input.manifestFile);
      continue;
    }
    const major = typeof raw === "number" ? raw : undefined;
    const variant =
      major === undefined
        ? undefined
        : input.variants.find((candidate) => candidate.major === major);
    if (major !== undefined && variant === undefined) {
      add(
        `entry ${id}: postgres_major ${String(major)} has no snapshot variant`,
        input.manifestFile,
      );
      continue;
    }
    const found =
      codeFile(entry) === null
        ? findingsOn(entry, (variant ?? primaryVariant(input)).findings)
        : [
            ...codeFindingsOn(entry, input.code[0].findings),
            ...moduleFindingsFor(entry, input.code[0].findings),
          ];
    if (found === null) {
      add(`entry ${id}: its location names no database object and no file`, input.manifestFile);
      continue;
    }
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
    const gap = entry["expected_gap"];
    for (const problem of gapProblems(entry, input.code[0])) here(problem);
    for (const problem of reachProblems(entry, input.code[0])) here(problem);
    if (!pending) {
      for (const ruleId of expected.filter((ruleId) => !fired.has(ruleId))) {
        here(`expected rule ${ruleId} has no finding on the entry's objects`);
      }
      if (entry["kind"] === "tie" && expected.length === 0 && gap === undefined)
        here("a tie lists no rule");
    }
    if (entry["kind"] === "control") {
      const ties = found.filter(isTie);
      for (const ruleId of new Set(ties.map((finding) => finding.rule_id))) {
        here(`a control has a tie from rule ${ruleId}`);
      }
    }
  }
  return firedOnEntries;
}

/** Every URL in a pack file, comments included, is on an accepted host and path. */
function checkFileUrls(
  label: string,
  packFile: RulesInput["packManifest"],
  add: (message: string, file: string | undefined) => void,
): void {
  for (const match of packFile.text.matchAll(/https?:\/\/[^\s"'`<>()]+/g)) {
    const url = match[0].replace(/[.,;:]+$/, "");
    if (!acceptedSource(url)) {
      add(`${label}: source '${url}' is not on an accepted host and path (R3)`, packFile.file);
    }
  }
}

/** Finding ids are unique within one snapshot. */
function checkIds(
  snapshot: string,
  findings: readonly Finding[],
  add: (message: string, file: string | undefined) => void,
): void {
  const ids = new Map<string, string>();
  for (const finding of findings) {
    const held = ids.get(finding.id);
    if (held !== undefined) {
      add(
        `findings of rules ${held} and ${finding.rule_id} share the id ${finding.id} in ${snapshot}`,
        undefined,
      );
    }
    ids.set(finding.id, finding.rule_id);
  }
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
  checkFileUrls("pack manifest", input.packManifest, add);
  checkFileUrls("code pack", input.codePack, add);

  const primary = primaryVariant(input);
  const [code, again] = input.code;
  const fired = new Set([...primary.findings, ...code.findings].map((finding) => finding.rule_id));
  for (const rule of input.pack.rules) {
    if (!fired.has(rule.id)) {
      add(
        `rule ${rule.id} fires on no finding of the primary snapshot or the fixture's code (R4)`,
        input.files[rule.id],
      );
    }
  }
  // A finding on a kind the manifest mapping leaves out could never be held to an entry.
  const unplaced = new Set<string>();
  for (const finding of primary.findings) {
    if (MANIFEST_OBJECT[finding.subject.kind] !== null) continue;
    const key = `${finding.rule_id} ${finding.subject.kind}`;
    if (unplaced.has(key)) continue;
    unplaced.add(key);
    add(
      `rule ${finding.rule_id} has a finding on a subject of kind ${finding.subject.kind}, which scripts/lib/fixture-subjects.ts does not place`,
      input.files[finding.rule_id],
    );
  }

  checkIds("the primary snapshot", primary.findings, add);
  for (const variant of input.variants) {
    if (variant.major !== PRIMARY_MAJOR) checkIds(variant.file, variant.findings, add);
  }

  checkIds("the code scan", code.findings, add);
  if (JSON.stringify(code) !== JSON.stringify(again)) {
    add("two scans of the fixture's code differ", undefined);
  }

  const firedOnEntries = checkEntries(input, add);
  checkOwners(input, add);
  for (const rule of input.pack.rules) {
    if (fired.has(rule.id) && !firedOnEntries.has(rule.id)) {
      add(`rule ${rule.id} fires on no manifest entry (R4)`, input.files[rule.id]);
    }
  }
  return problems;
}
