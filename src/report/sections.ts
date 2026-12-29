// The sections of the HTML and Markdown reports, in order, built from an audit report.
import { FEATURE_AREAS } from "../model/areas.ts";
import {
  CONFIDENCES,
  SEVERITIES,
  TIE_KINDS,
  TIE_SEVERITIES,
  type InputStatus,
} from "../model/enumerations.ts";
import { subjectDisplay, type Finding, type SourceRef } from "../model/finding.ts";
import { postureWarning } from "../model/posture.ts";
import type { AuditReport, RuleSummary } from "../model/report.ts";
import type { AreaScore } from "../model/score.ts";
import {
  codeInline,
  linkInline,
  list,
  paragraph,
  say,
  sentences,
  textInline,
  type DocumentBlock,
  type ReportDocument,
  type Inline,
  type ListItem,
  type Phrase,
  type TableModel,
  type TableRow,
  type ReportSection,
} from "./document.ts";
import { planBlocks } from "./plan-blocks.ts";
import { inputStates, LAYER_ORDER, NO_DESTINATION, shimsSentence } from "./plan-view.ts";
import { groups, scanState, selectFindings, type Group } from "./select.ts";
import {
  CONFIDENTIAL,
  EXPERIMENTAL_TITLE,
  EXPIRED_MARKER,
  hostedReferenceLine,
  INDEPENDENCE,
  INVENTORY_DIFFERS,
  INVENTORY_NONE,
  NOTE_ON_BLOCKS,
  NOTHING_SCANNED,
  ONLY_CODE_COUNTED,
  ONLY_CODE_READ,
  possibleTitle,
  RESOLUTION_COLUMNS,
  SCORE_NOTES,
  SELF_HOSTED_UNKNOWN,
  SEVERITY_COLUMN,
  shimUse,
  spaced,
  STATEMENTS,
  TIE_COLUMN,
  UNVERIFIED_TLS,
} from "./wording.ts";

const SERIOUS_FIRST = [...TIE_SEVERITIES].reverse();

const fact = (label: string, ...content: Inline[]): ListItem => ({
  content: [textInline(`${label}: `), ...content],
});

/** Values from outside, each in its own code span, with commas between. */
const codes = (values: readonly string[]): Inline[] =>
  values.flatMap((value, at) =>
    at === 0 ? [codeInline(value)] : [textInline(", "), codeInline(value)],
  );

/** The sentence that stands where there is nothing to count, or null where there is. */
function refusal(report: AuditReport): string | null {
  const state = scanState(report);
  if (state === "nothing") return NOTHING_SCANNED;
  return state === "code-unmatched" ? ONLY_CODE_READ : null;
}

const incomplete = (report: AuditReport): AuditReport["coverage"] =>
  report.coverage.filter((entry) => entry.status !== "complete");

/** What the terminal warns of at the top. */
function warnings(report: AuditReport): DocumentBlock[] {
  const posture = report.connecting_role === null ? null : postureWarning(report.connecting_role);
  const { platform } = report;
  const scoped =
    platform?.deployment === "hosted" || platform?.deployment === "self-hosted-or-local";
  const inventory =
    !scoped || platform.inventory === "matched"
      ? []
      : [platform.inventory === "differs" ? INVENTORY_DIFFERS : INVENTORY_NONE];
  return [
    ...(report.tls === "unverified" ? [UNVERIFIED_TLS] : []),
    ...(posture === null ? [] : [posture]),
    ...inventory,
  ].map((sentence): DocumentBlock => ({
    kind: "paragraph",
    content: [textInline(sentence)],
    warning: true,
  }));
}

function countTable(caption: string, head: string, rows: [string, number][]): DocumentBlock {
  return {
    kind: "table",
    table: {
      caption: [textInline(caption)],
      head: [head, "Findings"],
      rows: rows.map(([label, count]) => ({
        cells: [[textInline(label)], [textInline(String(count))]],
      })),
      numeric: [1],
    },
  };
}

function summary(report: AuditReport): DocumentBlock[] {
  const gaps = incomplete(report).length;
  const refused = refusal(report);
  const { counted } = selectFindings(report);
  const count = (keep: (finding: Finding) => boolean): number => counted.filter(keep).length;
  return [
    list([
      ...inputStates(report).map(({ input, state }) => fact(spaced(input), textInline(state))),
      // A count of no gaps would read as a complete scan where there was none.
      ...(gaps === 0 && scanState(report) === "nothing"
        ? []
        : [fact("Coverage gaps", textInline(String(gaps)))]),
    ]),
    ...warnings(report),
    ...(scanState(report) === "code-only" ? [say(ONLY_CODE_COUNTED)] : []),
    ...(refused !== null
      ? [say(refused)]
      : [
          countTable(
            "Counted ties by tie kind",
            "Tie kind",
            TIE_KINDS.map((kind) => [TIE_COLUMN[kind], count((f) => f.tie_kind === kind)]),
          ),
          countTable(
            "Counted findings by severity",
            "Severity",
            [...SEVERITIES]
              .reverse()
              .map((severity) => [spaced(severity), count((f) => f.severity === severity)]),
          ),
          say(NOTE_ON_BLOCKS),
        ]),
  ];
}

function gapBlocks(report: AuditReport): DocumentBlock[] {
  const gaps = incomplete(report);
  if (gaps.length === 0) {
    return scanState(report) === "nothing" ? [] : [say("Coverage gaps: none")];
  }
  return [
    {
      kind: "table",
      table: {
        caption: [textInline("Coverage gaps")],
        head: ["Query", "Status", "Rows", "Detail"],
        rows: gaps.map(({ query, status, rows, detail }) => ({
          cells: [
            [codeInline(query)],
            [textInline(status)],
            [textInline(String(rows))],
            detail === null ? [] : [codeInline(detail)],
          ],
        })),
        numeric: [2],
      },
    },
  ];
}

function inputs(report: AuditReport): DocumentBlock[] {
  return [
    {
      kind: "table",
      table: {
        caption: [textInline("Inputs")],
        head: ["Input", "State"],
        rows: inputStates(report).map(({ input, state }) => ({
          cells: [[textInline(spaced(input))], [textInline(state)]],
        })),
        numeric: [],
      },
    },
    ...gapBlocks(report),
  ];
}

function areaScore(entry: AreaScore): DocumentBlock[] {
  const share = entry.share === null ? "" : `, share ${entry.share.tied}/${entry.share.total} tied`;
  const state =
    entry.band === null
      ? spaced(entry.status)
      : `band ${spaced(entry.band)}, status ${spaced(entry.status)}${share}`;
  const gaps = entry.gaps.map(({ input, status }) => `${spaced(input)} ${spaced(status)}`);
  const ties = entry.ties ?? [];
  const resolved = ties.some((row) => row.resolutions !== undefined);
  const head = [
    "Confidence",
    ...SERIOUS_FIRST.map((severity) => SEVERITY_COLUMN[severity]),
    ...TIE_KINDS.map((kind) => TIE_COLUMN[kind]),
    ...(resolved ? RESOLUTION_COLUMNS : []),
  ];
  const rows = ties.map((row): TableRow => {
    const counts = [
      ...SERIOUS_FIRST.map((severity) => row.severities[severity]),
      ...TIE_KINDS.map((kind) => row.tie_kinds[kind]),
      ...(resolved ? [row.resolutions?.shim, row.resolutions?.per_item] : []),
    ];
    return {
      cells: [
        [textInline(row.confidence)],
        ...counts.map((count): Phrase => (count === undefined ? [] : [textInline(String(count))])),
      ],
    };
  });
  return [
    { kind: "heading", level: 3, title: [textInline(entry.area)] },
    say(state),
    ...(gaps.length === 0 ? [] : [say(`gaps: ${gaps.join(", ")}`)]),
    ...(rows.length === 0
      ? []
      : [
          {
            kind: "table" as const,
            table: {
              caption: [textInline(`Ties in ${entry.area} by confidence`)],
              head,
              rows,
              numeric: head.map((_, column) => column).slice(1),
            },
          },
        ]),
  ];
}

function scores(report: AuditReport): DocumentBlock[] {
  const refused = refusal(report);
  if (refused !== null) return [say(refused)];
  if (report.score === undefined) return [say("This report carries no score.")];
  return [...report.score.areas.flatMap(areaScore), say(SCORE_NOTES)];
}

/** Where a finding was found. */
function place({ subject, location }: Finding): Phrase {
  if (location.input === "code") {
    return [codeInline(`${location.file}:${location.line}:${location.column}`)];
  }
  return location.input === "project-config"
    ? [codeInline(location.file), textInline(", key "), codeInline(location.key)]
    : [textInline(`database ${spaced(subject.kind)}`)];
}

function findingRow(finding: Finding): TableRow {
  const { subject, location, evidence, reaches, shim } = finding;
  const marker = finding.suppression?.expired === true ? [textInline(EXPIRED_MARKER)] : [];
  return {
    cells: [
      [codeInline(location.input === "code" ? subject.name : subjectDisplay(subject)), ...marker],
      [textInline(finding.confidence)],
      place(finding),
      evidence.path.length === 0 ? [] : [codeInline(evidence.path.join(" > "))],
      reaches === undefined
        ? []
        : [textInline(`${reaches.kind} `), codeInline(subjectDisplay(reaches))],
      shim === undefined ? [] : [codeInline(shim)],
    ],
    facets: {
      area: finding.area,
      severity: finding.severity,
      confidence: finding.confidence,
      tieKind: finding.tie_kind,
    },
  };
}

const FINDING_HEAD = ["Subject", "Confidence", "Place", "Evidence path", "Reaches", "Shim"];
/** A group's table leaves one of these out where no finding of the group has a value for it. */
const OPTIONAL_COLUMNS = ["Evidence path", "Reaches", "Shim"];

function findingTable(findings: readonly Finding[]): Pick<TableModel, "head" | "rows"> {
  const rows = findings.map(findingRow);
  const kept = FINDING_HEAD.flatMap((title, column) =>
    !OPTIONAL_COLUMNS.includes(title) || rows.some(({ cells }) => cells[column]?.length !== 0)
      ? [column]
      : [],
  );
  return {
    head: kept.map((column) => FINDING_HEAD[column] ?? ""),
    rows: rows.map((row) => ({ ...row, cells: kept.map((column) => row.cells[column] ?? []) })),
  };
}

const WORDING: Partial<Record<NonNullable<RuleSummary["wording"]>, string>> = {
  "self-hosted": "The self-hosted wording is used.",
  "hosted-deployment-unknown": SELF_HOSTED_UNKNOWN,
};

function ruleGroup(group: Group, rules: ReadonlyMap<string, RuleSummary>): DocumentBlock[] {
  const [first] = group.findings;
  if (first === undefined) return [];
  const rule = rules.get(group.ruleId);
  const wording = rule?.wording === undefined ? undefined : WORDING[rule.wording];
  return [
    {
      kind: "group",
      title: [codeInline(rule?.title ?? group.ruleId)],
      facts: [
        fact("Rule", codeInline(group.ruleId)),
        fact("Area", textInline(group.area)),
        fact("Severity", textInline(spaced(first.severity))),
        fact("Tie kind", textInline(first.tie_kind === null ? "none" : spaced(first.tie_kind))),
        fact("Count", textInline(String(group.findings.length))),
        ...(rule === undefined
          ? []
          : [
              fact("Why", textInline(rule.rationale)),
              fact("Resolution", textInline(rule.resolution)),
            ]),
        ...(wording === undefined ? [] : [{ content: [textInline(wording)] }]),
      ],
      table: {
        caption: [textInline("Findings of "), codeInline(group.ruleId)],
        ...findingTable(group.findings),
        numeric: [],
      },
    },
  ];
}

function findings(report: AuditReport): DocumentBlock[] {
  const refused = refusal(report);
  if (refused !== null) return [say(refused)];
  const { counted, possible, experimental } = selectFindings(report);
  const rules = new Map(report.rules.map((rule) => [rule.id, rule]));
  const part = (title: string, found: readonly Finding[]): DocumentBlock[] => [
    { kind: "heading", level: 3, title: [textInline(title)] },
    ...(found.length === 0
      ? [say("none")]
      : groups(found).flatMap((group) => ruleGroup(group, rules))),
  ];
  return [
    ...(scanState(report) === "code-only" ? [say(ONLY_CODE_COUNTED)] : []),
    ...part("Counted findings", counted),
    ...(possible.length === 0 ? [] : part(possibleTitle(report.score !== undefined), possible)),
    ...(experimental.length === 0 ? [] : part(EXPERIMENTAL_TITLE, experimental)),
  ];
}

function plan(report: AuditReport): DocumentBlock[] {
  if (report.plan === undefined) return [say("This report carries no plan.")];
  const { missing, layers, leftOut } = planBlocks(report, report.plan, 3);
  return [
    ...missing,
    sentences([NO_DESTINATION, LAYER_ORDER, shimsSentence(report.plan)]),
    ...layers,
    leftOut,
  ];
}

/** What an empty list of installed shims means, by how far the database was read. */
const NO_SHIM_FOUND: Record<InputStatus, string> = {
  scanned: "No installed shim was recognised.",
  incomplete: "The database was not completely scanned, so installed shims are not known.",
  "not-provided": "The database was not scanned, so installed shims are not known.",
};

function shims(report: AuditReport): DocumentBlock[] {
  const installed = report.installed_shims ?? [];
  const named = [...new Set((report.plan?.steps ?? []).flatMap((step) => step.shims))].sort();
  const none = NO_SHIM_FOUND[report.inputs.database];
  return [
    installed.length === 0
      ? say(none)
      : {
          kind: "table",
          table: {
            caption: [textInline("Installed shims")],
            head: ["Shim", "Version", "State", "Dependents"],
            rows: installed.map((shim) => {
              const newer = shim.state === "outdated" ? ` (${shim.shipped_version} shipped)` : "";
              const dependents = shim.dependents.map(subjectDisplay);
              return {
                cells: [
                  [codeInline(shim.id)],
                  [textInline(`${shim.version}${newer}`)],
                  [textInline(spaced(shim.state))],
                  [
                    textInline(shimUse(shim)),
                    ...(dependents.length === 0 ? [] : [textInline(": "), ...codes(dependents)]),
                  ],
                ],
              };
            }),
            numeric: [],
          },
        },
    named.length === 0
      ? say("The plan names no shim.")
      : paragraph(textInline("Shims the plan names: "), ...codes(named)),
  ];
}

function suppressions(report: AuditReport): DocumentBlock[] {
  const all = report.findings.filter((finding) => finding.suppression !== undefined);
  if (all.length === 0) return [say("No finding is suppressed.")];
  const counted = new Set(selectFindings(report).counted);
  const status = (finding: Finding): string => {
    if (finding.suppression?.expired !== true) return "not listed or counted";
    return counted.has(finding) ? "expired, counted again" : "expired, listed again, not counted";
  };
  return [
    {
      kind: "table",
      table: {
        caption: [textInline("Suppressed findings, the expired ones included")],
        head: ["Rule", "Subject", "Place", "Reason", "Expires", "By", "Status"],
        rows: all.map((finding) => ({
          cells: [
            [codeInline(finding.rule_id)],
            [codeInline(subjectDisplay(finding.subject))],
            place(finding),
            [codeInline(finding.suppression?.reason ?? "")],
            [textInline(finding.suppression?.expires ?? "no expiry")],
            [
              textInline(
                finding.suppression?.by === "inline" ? "inline directive" : "configuration file",
              ),
            ],
            [textInline(status(finding))],
          ],
        })),
        numeric: [],
      },
    },
  ];
}

function platformFacts(report: AuditReport): ListItem[] {
  const { platform, exposed_schemas: exposed } = report;
  return [
    ...(platform === null
      ? []
      : [
          fact("Platform deployment", textInline(spaced(platform.deployment))),
          fact("Platform inventory", textInline(spaced(platform.inventory))),
          fact("Basis", textInline(platform.basis.map(spaced).join(", "))),
          {
            content: [textInline(hostedReferenceLine(platform.hosted_reference, (value) => value))],
          },
        ]),
    ...(exposed === null
      ? []
      : [
          fact(
            "Exposed schemas",
            ...codes(exposed.values),
            textInline(` (from ${exposed.source})`),
          ),
        ]),
  ];
}

function codeFacts({ code: read, inputs }: AuditReport): ListItem[] {
  if (read === null) {
    const state =
      inputs.code === "scanned"
        ? "no source file was found"
        : (inputStates({ inputs }).find(({ input }) => input === "code")?.state ?? "");
    return [fact("Code", textInline(state))];
  }
  const { files, ignored, links_skipped: links } = read;
  const sources = ignored.map(({ source, skipped }) => `${skipped} by ${source}`);
  return [
    fact(
      "Code files",
      textInline(`${files.parsed} parsed, ${files.skipped} skipped, ${files.failed} failed`),
    ),
    fact("Code ignored", textInline(`${sources.join(", ")}; links skipped: ${links}`)),
  ];
}

function configFacts({ config }: AuditReport): ListItem[] {
  if (config === null) return [fact("Configuration", textInline("none applied"))];
  return [
    fact(
      "Configuration",
      codeInline(config.path),
      textInline(", digest "),
      codeInline(config.digest),
    ),
    {
      content: [textInline(`Rules switched off: ${config.rules_off.length}`)],
      items: config.rules_off.map(({ id, reason }) => ({
        content: [codeInline(id), textInline(": "), codeInline(reason)],
      })),
    },
  ];
}

function sourceItems(report: AuditReport): ListItem[] {
  const byRule = new Map<string, Map<string, SourceRef>>();
  for (const { rule_id: rule, sources } of report.findings) {
    const own = byRule.get(rule) ?? new Map<string, SourceRef>();
    for (const source of sources) own.set(`${source.url} ${source.read}`, source);
    byRule.set(rule, own);
  }
  return [...byRule.keys()].sort().map((rule) => ({
    content: [codeInline(rule)],
    items: [...(byRule.get(rule)?.values() ?? [])].map(({ url, read }) => ({
      content: [linkInline(url, url), textInline(` (read ${read})`)],
    })),
  }));
}

function method(report: AuditReport): DocumentBlock[] {
  const { pack, tool, label, tls, connecting_role: role } = report;
  const posture =
    role === null
      ? "no database was given"
      : (postureWarning(role) ??
        "holds none of superuser, row security bypass, user table ownership or write access");
  const sources = sourceItems(report);
  return [
    list([
      fact("Tool", textInline(`${tool.name} `), codeInline(tool.version)),
      fact("Scanned at", codeInline(report.created_at)),
      fact("Label", ...(label === null ? [textInline("none")] : [codeInline(label)])),
      fact("TLS", textInline(tls ?? "no database was given")),
      fact("Connecting role", textInline(posture)),
      ...platformFacts(report),
      ...codeFacts(report),
      ...configFacts(report),
      fact(
        "Rule pack",
        codeInline(pack.version),
        textInline(`, format ${pack.format_version}, digest `),
        codeInline(pack.digest),
      ),
      ...pack.external.map((external) =>
        fact(
          "External pack",
          codeInline(external.name),
          textInline(" "),
          codeInline(external.version),
          textInline(" "),
          codeInline(external.digest),
        ),
      ),
      ...(report.rules.some((rule) => rule.wording === "hosted-deployment-unknown")
        ? [{ content: [textInline(SELF_HOSTED_UNKNOWN)] }]
        : []),
    ]),
    ...(sources.length === 0
      ? []
      : [
          { kind: "heading" as const, level: 3 as const, title: [textInline("Sources by rule")] },
          list(sources),
        ]),
    say(CONFIDENTIAL),
  ];
}

export function documentOf(report: AuditReport): ReportDocument {
  const section = (id: string, title: string, blocks: DocumentBlock[]): ReportSection => ({
    id,
    title,
    blocks,
  });
  const label = report.label === null ? [] : [textInline(", label "), codeInline(report.label)];
  return {
    title: "Nightwell report",
    intro: [paragraph(textInline("Rule pack "), codeInline(report.pack.version), ...label)],
    sections: [
      section("summary", "Summary", summary(report)),
      section("inputs", "Inputs and coverage gaps", inputs(report)),
      section("not-assessed", "Not assessed", [sentences(report.not_assessed)]),
      section("scores", "Scores", scores(report)),
      section("findings", "Findings", findings(report)),
      section("plan", "Migration plan", plan(report)),
      section("shims", "Compatibility shims", shims(report)),
      section("suppressions", "Suppressions", suppressions(report)),
      section("method", "Method", method(report)),
      section("ties", "What a tie is", [sentences(STATEMENTS)]),
      section("independence", "Independence", [say(INDEPENDENCE)]),
    ],
  };
}

/** The values a filter offers: those present, in the order of their enumeration. */
export function presentFacets(
  rows: readonly TableRow[],
): { name: string; label: string; values: string[] }[] {
  const facets = rows.flatMap((row) => row.facets ?? []);
  const present = <Value>(order: readonly Value[], found: readonly Value[]): Value[] =>
    order.filter((value) => found.includes(value));
  return [
    {
      name: "area",
      label: "Area",
      values: present<string>(
        FEATURE_AREAS,
        facets.map((f) => f.area),
      ),
    },
    {
      name: "severity",
      label: "Severity",
      values: present<string>(
        SEVERITIES,
        facets.map((f) => f.severity),
      ),
    },
    {
      name: "confidence",
      label: "Confidence",
      values: present<string>(
        CONFIDENCES,
        facets.map((f) => f.confidence),
      ),
    },
    {
      name: "tie-kind",
      label: "Tie kind",
      values: present<string>(
        [...TIE_KINDS, "none"],
        facets.map((f) => f.tieKind ?? "none"),
      ),
    },
  ];
}
