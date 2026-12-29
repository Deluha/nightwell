import { FEATURE_AREAS, type FeatureArea } from "../model/areas.ts";
import {
  CONFIDENCES,
  INPUTS,
  TIE_KINDS,
  TIE_SEVERITIES,
  type Severity,
  type IgnoreSource,
  type TieKind,
} from "../model/enumerations.ts";
import { subjectDisplay, type Finding } from "../model/finding.ts";
import { postureWarning } from "../model/posture.ts";
import {
  DATABASE_VARIABLE,
  splitFindings,
  type AuditReport,
  type RenderOptions,
} from "../model/report.ts";
import type { AreaScore, ConfidenceTies } from "../model/score.ts";
import { paint, visibleLength, type Style } from "./ansi.ts";
import { encodeForTerminal as encode, encodeWithin, encodeWithinMiddle } from "./encode.ts";

const DEFAULT_WIDTH = 100;
const MIN_WIDTH = 80;
const FIRST_SUBJECTS = 3;
const SEPARATOR = "|";
const NOTE_ON_BLOCKS =
  "Severity and tie kind are two counts of the same ties; the blocks are not added together.";
const NOT_ASSESSED_LABEL = "Not assessed: ";

// R11: stated in every terminal summary and in both text forms of the plan.
export const STATEMENTS = [
  "A tie is a dependency, not a defect.",
  "Nightwell is not a security or performance linter.",
];
const NEXT_STEPS = [
  "nightwell audit --format json --out report.json",
  "nightwell render report.json",
];
const PLAN_STEP = "nightwell plan";
const ADD_DATABASE = [`nightwell audit --db env:${DATABASE_VARIABLE}`];

// Zero counts and empty lists would read as "no ties found", so this stands in their place.
const NOTHING_SCANNED =
  "The database was not scanned, so no ties are counted or listed. This says nothing about whether the project has any.";
const ONLY_CODE_READ =
  "No ties are counted or listed: the database was not scanned, and no rule matched the code that was read. This says nothing about whether the project has any.";
const ONLY_CODE_COUNTED =
  "The database was not scanned, so only ties found in the project's files are counted and listed.";

const SEVERITY_COLUMN: Record<Severity, string> = {
  portable: "portable",
  "needs-replacement": "replacement",
  "needs-redesign": "redesign",
};
const SEVERITY_STYLE: Record<Severity, Style> = {
  portable: "green",
  "needs-replacement": "yellow",
  "needs-redesign": "red",
};
const TIE_COLUMN: Record<TieKind, string> = {
  "postgres-extension": "extension",
  "open-source-service": "open-source",
  "hosted-platform": "hosted-only",
};

const SERIOUS_FIRST = [...TIE_SEVERITIES].reverse();

interface Context {
  report: AuditReport;
  color: boolean;
  verbose: boolean;
  width: number;
}

export const spaced = (value: string): string => value.replaceAll("-", " ");
const words = (value: string): string => spaced(encode(value));

/** Greedy wrap of already encoded items; every line starts with the indent. */
export function wrap(
  items: readonly string[],
  separator: string,
  indent: string,
  width: number,
  glue = " ",
): string[] {
  const lines: string[] = [];
  let line = "";
  items.forEach((item, index) => {
    const piece = index < items.length - 1 ? `${item}${separator}` : item;
    const candidate = line === "" ? piece : `${line}${glue}${piece}`;
    if (line !== "" && indent.length + visibleLength(candidate) > width) {
      lines.push(`${indent}${line}`);
      line = piece;
    } else {
      line = candidate;
    }
  });
  if (line !== "") lines.push(`${indent}${line}`);
  return lines;
}

function header({ report, width }: Context): string {
  const base = `Nightwell audit · pack ${encode(report.pack.version)}`;
  if (report.label === null) return base;
  const room = Math.max(10, width - base.length - " · label: ".length);
  return `${base} · label: ${encodeWithin(report.label, room)}`;
}

const UNVERIFIED_TLS = "TLS certificate verification was turned off for this scan.";

function configuration({ report, width }: Context): string[] {
  if (report.config === null) return [];
  const { path, digest, rules_off: off } = report.config;
  const indent = "          ";
  return [
    `Config    ${encodeWithin(path, width - indent.length)}`,
    `${indent}digest: ${encode(digest)}   rules switched off: ${off.length}`,
  ];
}

function inputs({ report }: Context): string {
  const parts = INPUTS.map((input) => `${words(input)}: ${words(report.inputs[input])}`);
  return `Inputs    ${parts.join("   ")}`;
}

const IGNORED_BY: Record<IgnoreSource, string> = {
  default: "by default",
  gitignore: "by .gitignore",
  config: "by the configuration",
};

function code({ report, width }: Context): string[] {
  if (report.code === null) return [];
  const { files, ignored, links_skipped: links } = report.code;
  const indent = "          ";
  const sources = ignored.map(({ source, skipped }) => `${skipped} ${IGNORED_BY[source]}`);
  const lines = [
    `files: ${files.parsed} parsed, ${files.skipped} skipped, ${files.failed} failed`,
    `ignored: ${sources.join(", ")}; links skipped: ${links}`,
  ];
  return lines.flatMap((line, index) =>
    wrap(line.split(" "), "", "", width - indent.length).map(
      (part, row) => `${index === 0 && row === 0 ? "Code      " : indent}${part}`,
    ),
  );
}

const BASIS_LABEL = "          basis: ";
const INVENTORY_DIFFERS =
  "The platform inventory differs from this database: findings on managed-schema objects and database-level grants that the inventory does not list are capped at probable.";
const INVENTORY_NONE =
  "No platform inventory applies to this database: objects in the managed schemas were skipped.";

// The pack's hosted reference, stated once (R11): what the rules were and were not checked against.
const HOSTED_REFERENCE_LINE = (value: string): string =>
  value === "none"
    ? "hosted reference: none (rules proven on local boots only)"
    : `hosted reference: ${encode(value)}`;

/** The deployment, what it rests on, and what the inventory state means for the findings. */
function platform({ report, width }: Context): string[] {
  if (report.platform === null) return [];
  const { deployment, basis, inventory, hosted_reference: hostedReference } = report.platform;
  const hasInventoryScope = deployment === "hosted" || deployment === "self-hosted-or-local";
  const note =
    !hasInventoryScope || inventory === "matched"
      ? []
      : wrap(
          (inventory === "differs" ? INVENTORY_DIFFERS : INVENTORY_NONE).split(" "),
          "",
          "",
          width,
        );
  return [
    `Platform  deployment: ${words(deployment)}   inventory: ${words(inventory)}`,
    ...wrap(basis.map(words), ",", "", width - BASIS_LABEL.length).map(
      (line, index) => `${index === 0 ? BASIS_LABEL : " ".repeat(BASIS_LABEL.length)}${line}`,
    ),
    `          ${HOSTED_REFERENCE_LINE(hostedReference)}`,
    ...note,
  ];
}

function countRows(findings: readonly Finding[]): string[][] {
  const rows = FEATURE_AREAS.map((area): [string, readonly Finding[]] => [
    area,
    findings.filter((finding) => finding.area === area),
  ]);
  const cells = (label: string, group: readonly Finding[]): string[] => [
    label,
    ...SERIOUS_FIRST.map((s) => String(group.filter((f) => f.severity === s).length)),
    ...TIE_KINDS.map((k) => String(group.filter((f) => f.tie_kind === k).length)),
    String(group.filter((f) => f.severity === "portable").length),
  ];
  return [...rows.map(([area, group]) => cells(`  ${area}`, group)), cells("  total", findings)];
}

/** Counts by area. The severity block and the tie-kind block are never added together (R11). */
function counts(findings: readonly Finding[], width: number): string[] {
  const head = [
    "Ties by area",
    ...SERIOUS_FIRST.map((s) => SEVERITY_COLUMN[s]),
    ...TIE_KINDS.map((k) => TIE_COLUMN[k]),
    SEVERITY_COLUMN.portable,
  ];
  const body = countRows(findings);
  const widths = head.map((cell, column) =>
    Math.max(cell.length, ...body.map((row) => row[column]?.length ?? 0)),
  );
  const severityEnd = 1 + SERIOUS_FIRST.length;
  const kindEnd = severityEnd + TIE_KINDS.length;
  const line = (row: readonly string[]): string => {
    const cells = row.map((cell, column) =>
      column === 0 ? cell.padEnd(widths[0] ?? 0) : cell.padStart(widths[column] ?? 0),
    );
    return [
      cells.slice(0, severityEnd).join("  "),
      cells.slice(severityEnd, kindEnd).join("  "),
      cells.slice(kindEnd).join("  "),
    ].join(`  ${SEPARATOR}  `);
  };
  return [line(head), ...body.map(line), ...wrap(NOTE_ON_BLOCKS.split(" "), "", "", width)];
}

const SCORE_HEAD = "Confidence";
const RESOLUTION_COLUMNS = ["by shim", "per item"];
const SCORE_NOTES =
  "Each confidence counts an item once; tie kinds are not added together. The score is not an effort or time estimate.";

/** The band, counts and share of each feature area; an area that was not scanned shows none. */
function scoreLines(areas: readonly AreaScore[], width: number): string[] {
  const labels = CONFIDENCES.map((confidence) => `  ${confidence}`);
  const first = Math.max(SCORE_HEAD.length, ...labels.map((label) => label.length));
  const severities = SERIOUS_FIRST.map((severity) => SEVERITY_COLUMN[severity]);
  const kinds = TIE_KINDS.map((kind) => TIE_COLUMN[kind]);
  const pad = (cells: readonly string[], heads: readonly string[]): string =>
    cells.map((cell, column) => cell.padStart(heads[column]?.length ?? 0)).join("  ");
  const row = (label: string, left: readonly string[], right: readonly string[]): string =>
    `${label.padEnd(first)}  ${pad(left, severities)}  ${SEPARATOR}  ${pad(right, kinds)}`;
  const split = areas.some((area) => area.ties?.some((ties) => ties.resolutions !== undefined));
  const header = row(SCORE_HEAD, severities, kinds);
  const block = `  ${SEPARATOR}  ${pad(RESOLUTION_COLUMNS, RESOLUTION_COLUMNS)}`;
  // Where the two columns do not fit beside the others, each row states them on a line of its own.
  const beside = header.length + block.length <= width;
  const counts = (label: string, ties: ConfidenceTies): string[] => {
    const line = row(
      label,
      SERIOUS_FIRST.map((severity) => String(ties.severities[severity])),
      TIE_KINDS.map((kind) => String(ties.tie_kinds[kind])),
    );
    if (ties.resolutions === undefined) return [line];
    const { shim, per_item } = ties.resolutions;
    if (!beside) return [line, `      by shim ${shim}, per item ${per_item}`];
    const cells = pad([String(shim), String(per_item)], RESOLUTION_COLUMNS);
    return [`${line}  ${SEPARATOR}  ${cells}`];
  };
  const body = areas.flatMap((entry) => {
    const share =
      entry.share === null ? "" : `, share ${entry.share.tied}/${entry.share.total} tied`;
    const summary =
      entry.band === null
        ? words(entry.status)
        : `band ${words(entry.band)}, status ${words(entry.status)}${share}`;
    const gaps = entry.gaps.map(({ input, status }) => `${words(input)} ${words(status)}`);
    return [
      `${encode(entry.area)}: ${summary}`,
      ...(gaps.length === 0 ? [] : wrap(`gaps: ${gaps.join(", ")}`.split(" "), "", "  ", width)),
      ...(entry.ties ?? []).flatMap((ties) => counts(`  ${encode(ties.confidence)}`, ties)),
    ];
  });
  return [
    "Dependency score by area",
    split && beside ? `${header}${block}` : header,
    ...body,
    ...wrap(SCORE_NOTES.split(" "), "", "", width),
  ];
}

interface Group {
  area: FeatureArea;
  ruleId: string;
  findings: Finding[];
}

export function groups(findings: readonly Finding[]): Group[] {
  const result: Group[] = [];
  for (const area of FEATURE_AREAS) {
    const inArea = findings.filter((finding) => finding.area === area);
    for (const ruleId of [...new Set(inArea.map((finding) => finding.rule_id))].sort()) {
      result.push({ area, ruleId, findings: inArea.filter((f) => f.rule_id === ruleId) });
    }
  }
  return result;
}

const EXPIRED_MARKER = " (suppression expired)";
/** A call of the code is told apart from another of its shape by its place. */
export function placed({ subject, location }: Finding): string {
  return location.input === "code"
    ? `${subject.name} at ${location.file}:${location.line}:${location.column}`
    : subjectDisplay(subject);
}

/** The subject of a finding as a listing names it. */
export const marked = (finding: Finding): string =>
  `${placed(finding)}${finding.suppression?.expired === true ? EXPIRED_MARKER : ""}`;

/** What tells subjects of one rule apart at their end: the place of a call, the grantee of a grant. */
export function distinctEnd({ location }: Finding, subject: string): string {
  if (location.input === "code") return `${location.file}:${location.line}:${location.column}`;
  const at = subject.lastIndexOf(" to ");
  return at < 0 ? "" : subject.slice(at);
}

/** One subject in full: the path is cut first, the subject only to leave room for the confidence. */
function listed(finding: Finding, indent: string, width: number): string[] {
  const room = width - indent.length;
  const marker = finding.suppression?.expired === true ? EXPIRED_MARKER : "";
  const confidence = `  ${finding.confidence}`;
  const name = placed(finding);
  const left = room - marker.length - confidence.length;
  const subject = encodeWithinMiddle(name, left, distinctEnd(finding, name));
  const head = `${subject}${marker}${confidence}`;
  const { path } = finding.evidence;
  const via = path.length === 0 ? "" : `  via ${path.join(" > ")}`;
  const spare = room - head.length;
  const line = `${indent}${head}${spare > 0 ? encodeWithin(via, spare) : ""}`;
  const { reaches } = finding;
  if (reaches === undefined) return [line];
  const object = `reaches ${reaches.kind} ${subjectDisplay(reaches)}`;
  return [line, `${indent}  ${encodeWithin(object, room - 2)}`];
}

function subjects(group: Group, { verbose, width }: Context): string[] {
  const indent = "      ";
  const room = width - indent.length;
  if (verbose) return group.findings.flatMap((finding) => listed(finding, indent, width));
  const rest = group.findings.length - FIRST_SUBJECTS;
  const shown = group.findings.slice(0, FIRST_SUBJECTS).map((finding, index, all) => {
    // The suffix and the separator that wrap adds count against the room of the line.
    const last = index === all.length - 1;
    const more = rest > 0 && last ? ` (+${rest} more)` : "";
    return `${encodeWithin(marked(finding), room - more.length - (last ? 0 : 1))}${more}`;
  });
  return wrap(shown, ",", indent, width);
}

/** The shim the findings of one rule name, with how many do when not all of them. */
function shimNote(findings: readonly Finding[]): string[] {
  const covered = findings.filter((finding) => finding.shim !== undefined);
  const shim = covered[0]?.shim;
  if (shim === undefined) return [];
  const some = covered.length < findings.length ? ` for ${covered.length}` : "";
  return [`shim: ${encode(shim)}${some}`];
}

function groupLines(group: Group, context: Context): string[] {
  const first = group.findings[0];
  if (first === undefined) return [];
  const title = context.report.rules.find((rule) => rule.id === group.ruleId)?.title;
  const severity = paint(encode(first.severity), SEVERITY_STYLE[first.severity], context.color);
  const kind = first.tie_kind === null ? "none" : encode(first.tie_kind);
  const id = ` (${encode(group.ruleId)})`;
  const room = Math.max(10, context.width - 2 - id.length);
  return [
    `  ${encodeWithin(title ?? group.ruleId, room)}${id}`,
    ...wrap(
      [
        `severity: ${severity}`,
        `tie kind: ${kind}`,
        `count: ${group.findings.length}`,
        ...shimNote(group.findings),
      ],
      "",
      "    ",
      context.width,
      "   ",
    ),
    ...subjects(group, context),
  ];
}

function findingsSection(title: string, findings: readonly Finding[], context: Context): string[] {
  const lines = [title];
  if (findings.length === 0) return [...lines, "  none"];
  let area: FeatureArea | null = null;
  for (const group of groups(findings)) {
    if (group.area !== area) {
      area = group.area;
      lines.push(paint(group.area, "bold", context.color));
    }
    lines.push(...groupLines(group, context));
  }
  return lines;
}

export function coverage({ report, width }: Pick<Context, "report" | "width">): string[] {
  const gaps = report.coverage.filter((entry) => entry.status !== "complete");
  if (gaps.length === 0) return ["Coverage gaps: none"];
  return [
    "Coverage gaps",
    ...gaps.map((entry) => {
      const detail = entry.detail === null ? "" : `  ${entry.detail}`;
      const text = `${entry.query}  ${entry.status}  rows ${entry.rows}${detail}`;
      return `  ${encodeWithin(text, width - 2)}`;
    }),
  ];
}

/** Matched by name and call shape alone, so listed apart and outside every total. */
const isPossibleCode = (finding: Finding): boolean =>
  finding.location.input === "code" && finding.confidence === "possible";

/** How sure the counted findings are, shown once a finding of the project's files is among them. */
function split(counted: readonly Finding[], width: number): string[] {
  if (!counted.some((finding) => finding.location.input !== "database")) return [];
  const parts = CONFIDENCES.map((confidence) => ({
    confidence,
    found: counted.filter((finding) => finding.confidence === confidence).length,
  }))
    .filter(({ confidence, found }) => confidence !== "possible" || found > 0)
    .map(({ confidence, found }) => `${found} ${confidence}`);
  return wrap(`Counted findings: ${parts.join(", ")}`.split(" "), "", "", width);
}

function suppressedLines(suppressed: readonly Finding[], { report, width }: Context): string[] {
  const inline = suppressed.filter((finding) => finding.suppression?.by === "inline").length;
  const bySource: [number, string][] = [
    [suppressed.length - inline, report.config?.path ?? "the configuration file"],
    [inline, "inline directives"],
  ];
  return bySource
    .filter(([count]) => count > 0)
    .map(
      ([count, source]) =>
        `  ${count} ${count === 1 ? "finding" : "findings"} suppressed by ${encodeWithin(source, width - 40)}`,
    );
}

/** One line for each installed shim; no section when the database carries none. */
function installed({ report, width }: Context): string[][] {
  const shims = report.installed_shims ?? [];
  if (shims.length === 0) return [];
  const lines = shims.map(({ id, version, shipped_version: shipped, state, dependents }) => {
    const newer = state === "outdated" ? ` (${shipped} shipped)` : "";
    const count = dependents.length;
    // In use with nothing listed: another shim, an unlisted dependent, a listed object without the
    // marker or an incomplete read holds it.
    const use =
      state === "in-use" && count === 0
        ? "no dependent object is listed"
        : `${count} ${count === 1 ? "object depends" : "objects depend"} on it`;
    const text = `${id}  version ${version}${newer}  ${words(state)}: ${use}`;
    return `  ${encodeWithin(text, width - 2)}`;
  });
  return [["Installed shims", ...lines]];
}

/** The counts, the findings and the coverage gaps of what was scanned. */
function results(context: Context): string[][] {
  const { report, width } = context;
  // A suppression that has not expired takes its finding out of the listing; the JSON report keeps it.
  const {
    stable,
    experimental: separate,
    suppressed,
  } = splitFindings(report.findings, report.rules);
  const counted = stable.filter((finding) => !isPossibleCode(finding));
  const possible = stable.filter(isPossibleCode);
  const uncounted =
    report.score === undefined ? "not counted above" : "counted only as possible in the score";
  return [
    [...counts(counted, width), ...split(counted, width)],
    ...(report.score === undefined ? [] : [scoreLines(report.score.areas, width)]),
    findingsSection("Findings", counted, context),
    ...(possible.length === 0
      ? []
      : [
          findingsSection(
            `Possible matches, by name and call shape (${uncounted})`,
            possible,
            context,
          ),
        ]),
    ...(separate.length === 0
      ? []
      : [
          findingsSection(
            "Experimental rules (shown apart and not counted above)",
            separate,
            context,
          ),
        ]),
    ...(suppressed.length === 0
      ? []
      : [["Suppressed (not listed or counted above)", ...suppressedLines(suppressed, context)]]),
    ...installed(context),
    coverage(context),
  ];
}

/** The terminal summary: the same text for the same report and options. */
export function renderTerminal(report: AuditReport, options: RenderOptions): string {
  const context: Context = {
    report,
    color: options.color ?? false,
    verbose: options.verbose ?? false,
    width: Math.max(MIN_WIDTH, options.width ?? DEFAULT_WIDTH),
  };
  const { width } = context;
  const posture = report.connecting_role === null ? null : postureWarning(report.connecting_role);
  // Without the database there are no counts to show, whatever else was read.
  const unscanned = report.inputs.database === "not-provided";
  const sections = [
    [
      paint(header(context), "bold", context.color),
      ...(report.tls === "unverified" ? [paint(UNVERIFIED_TLS, "yellow", context.color)] : []),
      ...(posture === null
        ? []
        : wrap(posture.split(" ").map(encode), "", "", context.width).map((line) =>
            paint(line, "yellow", context.color),
          )),
      inputs(context),
      ...configuration(context),
      ...platform(context),
      ...code(context),
    ],
    ...(!unscanned
      ? results(context)
      : report.findings.length > 0
        ? [wrap(ONLY_CODE_COUNTED.split(" "), "", "", width), ...results(context)]
        : report.code === null
          ? [
              wrap(NOTHING_SCANNED.split(" "), "", "", width),
              ...(report.coverage.some((entry) => entry.status !== "complete")
                ? [coverage(context)]
                : []),
            ]
          : [wrap(ONLY_CODE_READ.split(" "), "", "", width), coverage(context)]),
    wrap(report.not_assessed.map(encode), ";", "", context.width - NOT_ASSESSED_LABEL.length).map(
      (line, index) =>
        index === 0
          ? `${NOT_ASSESSED_LABEL}${line}`
          : `${" ".repeat(NOT_ASSESSED_LABEL.length)}${line}`,
    ),
    [
      `Rule pack: ${encode(report.pack.version)}`,
      ...report.pack.external.map(
        (pack) =>
          `External pack: ${encode(pack.name)} ${encode(pack.version)} ${encode(pack.digest)}`,
      ),
      ...(report.rules.some((rule) => rule.wording === "hosted-deployment-unknown")
        ? [
            "Some rules have self-hosted wording; the deployment is unknown, so the hosted wording is used.",
          ]
        : []),
    ],
    wrap(STATEMENTS, "", "", context.width),
    [...(unscanned ? ADD_DATABASE : NEXT_STEPS), PLAN_STEP].map(
      (command, index) => `${index === 0 ? "Next: " : "      "}${command}`,
    ),
  ];
  return `${sections.map((section) => section.join("\n")).join("\n\n")}\n`;
}
