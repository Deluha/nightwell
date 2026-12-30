import { ConfigurationError } from "./errors.ts";
import type { OutputFormat, Severity } from "./enumerations.ts";
import { subjectKey, type Finding, type Subject } from "./finding.ts";

export const CONFIG_FILE_NAME = "nightwell.config.json";
export const MAX_CONFIG_BYTES = 64 * 1024;
export const MAX_LABEL_LENGTH = 200;
export const MAX_REASON_LENGTH = 500;
/** The caps of the code scan's ignore patterns, from the configuration file as from `.gitignore`. */
export const MAX_IGNORE_PATTERNS = 5000;
export const MAX_IGNORE_PATTERN_LENGTH = 1000;
export const SCHEMA_NAME_PATTERN = "^[A-Za-z_][A-Za-z0-9_$]{0,62}$";
export const DIGEST_PATTERN = "^sha256:[0-9a-f]{64}$";

const CONTROL_CHARACTERS = "\\u0000-\\u001f\\u007f-\\u009f";
// A reason is one line of 1 to MAX_REASON_LENGTH characters; one of only spaces is refused after parsing.
export const REASON_PATTERN = `^[^${CONTROL_CHARACTERS}]{1,${MAX_REASON_LENGTH}}$`;
// One line, so that an entry is one pattern.
export const IGNORE_LINE_PATTERN = `^[^${CONTROL_CHARACTERS}]{0,${MAX_IGNORE_PATTERN_LENGTH}}$`;

/** The text a label may be, as worded in a message. */
export const LABEL_RULE = `text of at most ${MAX_LABEL_LENGTH} characters without control characters`;

export function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export const isValidLabel = (text: string): boolean =>
  text.length <= MAX_LABEL_LENGTH && !hasControlCharacter(text);

export interface RuleSwitch {
  rule: string;
  reason: string;
}

export interface IdSuppression {
  id: string;
  reason: string;
  /** The last day the suppression applies, YYYY-MM-DD. */
  expires?: string;
}

export interface ObjectSuppression {
  rule: string;
  object: Subject;
  reason: string;
  expires?: string;
}

export type Suppression = IdSuppression | ObjectSuppression;

/** The configuration file, `nightwell.config.json`. */
export interface Config {
  schema_version: 1;
  label?: string;
  exposed_schemas?: string[];
  format?: OutputFormat;
  rules_off?: RuleSwitch[];
  suppressions?: Suppression[];
  /** Files the code scan leaves out, each a line of `.gitignore`. */
  ignore?: string[];
  /** What `check` fails on. */
  gate?: {
    /** The least severity of a new tie that fails; without it `needs-replacement`, that is, every tie. */
    fail_on?: Severity;
  };
}

/** A parsed configuration with what the report states about the file it came from. */
export interface AnalysisConfig {
  config: Config;
  /** Relative to the working directory, POSIX separators. */
  path: string;
  /** `sha256:` and the hex digest of the file's bytes. */
  digest: string;
  /** The analysis day, YYYY-MM-DD in UTC; passed in so analysis stays deterministic. */
  today: string;
}

export function suppressionMatches(suppression: Suppression, finding: Finding): boolean {
  return "id" in suppression
    ? suppression.id === finding.id
    : suppression.rule === finding.rule_id &&
        subjectKey(suppression.object) === subjectKey(finding.subject);
}

/** What a suppression is called where one of the configuration file's is named. */
export const suppressionName = (suppression: Suppression, index: number): string =>
  `suppression ${index} (${"id" in suppression ? `id ${suppression.id}` : `rule ${suppression.rule}`})`;

/** A suppression applies through its `expires` day. */
export const isExpired = (suppression: Suppression, today: string): boolean =>
  suppression.expires !== undefined && suppression.expires < today;

const isCalendarDay = (text: string): boolean => {
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text;
};

/** What the schema cannot say: a real calendar day, a reason of more than spaces, a valid label. */
export function configProblems(config: Config): string[] {
  const problems: string[] = [];
  if (config.label !== undefined && !isValidLabel(config.label)) {
    problems.push(`/label: is not ${LABEL_RULE}`);
  }
  if ((config.ignore?.length ?? 0) > MAX_IGNORE_PATTERNS) {
    problems.push(`/ignore: holds more than ${MAX_IGNORE_PATTERNS} patterns`);
  }
  const blank = (reason: string): boolean => reason.trim() === "";
  (config.rules_off ?? []).forEach((entry, i) => {
    if (blank(entry.reason)) problems.push(`/rules_off/${i}/reason: is empty`);
  });
  (config.suppressions ?? []).forEach((entry, i) => {
    if (blank(entry.reason)) problems.push(`/suppressions/${i}/reason: is empty`);
    if (entry.expires !== undefined && !isCalendarDay(entry.expires)) {
      problems.push(`/suppressions/${i}/expires: is not a calendar day`);
    }
  });
  return problems;
}

/** Throws when a rule the file names is not in the pack; the message names the entry, not its value. */
export function assertKnownRules(config: Config, ruleIds: Iterable<string>): void {
  const known = new Set(ruleIds);
  const unknown = (entry: string, index: number): ConfigurationError =>
    new ConfigurationError(
      `The configuration file names a rule that is not in the rule pack (${entry} ${index}). Correct the rule id.`,
    );
  (config.rules_off ?? []).forEach((entry, i) => {
    if (!known.has(entry.rule)) throw unknown("rules_off entry", i);
  });
  (config.suppressions ?? []).forEach((entry, i) => {
    if ("rule" in entry && !known.has(entry.rule)) throw unknown("suppressions entry", i);
  });
}
