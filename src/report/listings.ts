// The listings of `rules list`, `rules explain` and `reads`: each has a JSON form of its own, with a
// `schema_version`, and a terminal form. Everything a pack or a query file holds is encoded (R10).
import type { ReadList } from "../collect/queries.ts";
import { canonicalJson } from "../model/canonical.ts";
import type { FeatureArea } from "../model/areas.ts";
import type {
  Category,
  OutputFormat,
  RuleStatus,
  Severity,
  TieKind,
} from "../model/enumerations.ts";
import type { SourceRef } from "../model/finding.ts";
import {
  BUILT_IN_PACK_NAME,
  type Rule,
  type RulePack,
  type SelfHostedOverride,
} from "../model/rule.ts";
import { encodeForTerminal as encode, encodeWithin } from "./encode.ts";
import { wrap } from "./terminal.ts";

const WIDTH = 100;
const TITLE_WIDTH = 48;

export interface RuleListEntry {
  id: string;
  title: string;
  area: FeatureArea;
  category: Category;
  severity: Severity;
  tie_kind: TieKind | null;
  status: RuleStatus;
  /** `built-in`, or the name of the external pack. */
  pack: string;
}

export interface RuleList {
  schema_version: 1;
  rules: RuleListEntry[];
}

export interface RuleExplanation {
  schema_version: 1;
  rule: RuleListEntry & {
    since: string;
    verified: string;
    component: { name: string; licence: string };
    rationale: string;
    resolution: string;
    message: string;
    sources: SourceRef[];
    /** What the rule says instead on a self-hosted or local deployment; absent when it says the same. */
    self_hosted?: SelfHostedOverride;
  };
}

export interface ReadsListing extends ReadList {
  schema_version: 1;
}

const packOf = (pack: RulePack, id: string): string =>
  pack.external.find((entry) => entry.rule_ids.includes(id))?.name ?? BUILT_IN_PACK_NAME;

function entry(pack: RulePack, rule: Rule): RuleListEntry {
  return {
    id: rule.id,
    title: rule.title,
    area: rule.area,
    category: rule.category,
    severity: rule.severity,
    tie_kind: rule.tie_kind,
    status: rule.status,
    pack: packOf(pack, rule.id),
  };
}

export const listRules = (pack: RulePack): RuleList => ({
  schema_version: 1,
  rules: pack.rules.map((rule) => entry(pack, rule)),
});

/** The explanation of one rule, or null when the pack has no such id. */
export function explainRule(pack: RulePack, id: string): RuleExplanation | null {
  const rule = pack.rules.find((candidate) => candidate.id === id);
  if (rule === undefined) return null;
  return {
    schema_version: 1,
    rule: {
      ...entry(pack, rule),
      since: rule.since,
      verified: rule.verified,
      component: rule.component,
      rationale: rule.rationale,
      resolution: rule.resolution,
      message: rule.message,
      sources: rule.sources,
      ...(rule.self_hosted === undefined ? {} : { self_hosted: rule.self_hosted }),
    },
  };
}

export const listReads = (reads: ReadList): ReadsListing => ({ schema_version: 1, ...reads });

const NONE = "none";

function table(head: readonly string[], body: readonly (readonly string[])[]): string[] {
  const widths = head.map((cell, column) =>
    Math.max(cell.length, ...body.map((row) => row[column]?.length ?? 0)),
  );
  const line = (row: readonly string[]): string =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(head), ...body.map(line)];
}

function terminalRules(list: RuleList): string {
  const body = list.rules.map((rule) => [
    encode(rule.id),
    encodeWithin(rule.title, TITLE_WIDTH),
    encode(rule.area),
    encode(rule.category),
    encode(rule.severity),
    rule.tie_kind === null ? NONE : encode(rule.tie_kind),
    encode(rule.status),
    encode(rule.pack),
  ]);
  const head = ["id", "title", "area", "category", "severity", "tie kind", "status", "pack"];
  return `${table(head, body).join("\n")}\n`;
}

const text = (value: string, indent: string): string[] =>
  wrap(value.split(" ").map(encode), "", indent, WIDTH);

function sources(list: readonly SourceRef[]): string[] {
  return list.map((source) => `  ${encode(source.url)}  (read ${encode(source.read)})`);
}

function terminalExplanation({ rule }: RuleExplanation): string {
  const override = rule.self_hosted;
  const lines = [
    `${encode(rule.id)}  ${encode(rule.title)}`,
    `  area: ${encode(rule.area)}   category: ${encode(rule.category)}   severity: ${encode(rule.severity)}`,
    `  tie kind: ${rule.tie_kind === null ? NONE : encode(rule.tie_kind)}   status: ${encode(rule.status)}   pack: ${encode(rule.pack)}`,
    `  since ${encode(rule.since)}   verified ${encode(rule.verified)}   component: ${encode(rule.component.name)} (${encode(rule.component.licence)})`,
    "",
    "Rationale",
    ...text(rule.rationale, "  "),
    "",
    "Resolution",
    ...text(rule.resolution, "  "),
    "",
    "Message",
    `  ${encode(rule.message)}`,
    "",
    "Sources",
    ...sources(rule.sources),
  ];
  if (override !== undefined) {
    lines.push(
      "",
      "On a self-hosted or local deployment",
      `  tie kind: ${override.tie_kind === null ? NONE : encode(override.tie_kind)}`,
      `  Message: ${encode(override.message)}`,
      ...(override.rationale === undefined
        ? []
        : ["  Rationale", ...text(override.rationale, "    ")]),
      ...(override.resolution === undefined
        ? []
        : ["  Resolution", ...text(override.resolution, "    ")]),
      "  Sources",
      ...sources(override.sources).map((line) => `  ${line}`),
    );
  }
  return `${lines.join("\n")}\n`;
}

function terminalReads(reads: ReadsListing): string {
  const lines = [`Relations (${reads.relations.length})`];
  for (const { relation, columns, deny_list_exception: exception } of reads.relations) {
    const note = exception ? "   (deny-list exception: only these columns)" : "";
    lines.push(
      ...wrap(columns.map(encode), ",", "      ", WIDTH).map((line, index) =>
        index === 0 ? `  ${encode(relation)}${note}\n${line}` : line,
      ),
    );
  }
  lines.push("", `Functions (${reads.functions.length})`);
  for (const fn of reads.functions)
    lines.push(`  ${encode(fn.name)}(${fn.args.map(encode).join(", ")})`);
  lines.push("", `Value functions (${reads.value_functions.length})`);
  for (const name of reads.value_functions) lines.push(`  ${encode(name)}`);
  lines.push("", `Settings (${reads.settings.length})`);
  for (const name of reads.settings) lines.push(`  ${encode(name)}`);
  return `${lines.join("\n")}\n`;
}

/** Each listing in the requested form. */
export function renderListing(
  listing: RuleList | RuleExplanation | ReadsListing,
  format: OutputFormat,
): string {
  if (format === "json") return canonicalJson(listing);
  if ("rules" in listing) return terminalRules(listing);
  if ("rule" in listing) return terminalExplanation(listing);
  return terminalReads(listing);
}
