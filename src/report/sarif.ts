// The SARIF 2.1.0 form of a report, and of a comparison with the gate baseline. Every string that
// was read from outside the process is encoded (R10). A tie is not a defect, so no result has the
// level `error` and no rule a security severity (R11).
import type { CheckDocument, FindingRef } from "../model/baseline.ts";
import { canonicalJson, compareText } from "../model/canonical.ts";
import { INPUTS, SEVERITIES, type Severity, type SubjectKind } from "../model/enumerations.ts";
import { subjectDisplay, type Finding, type SourceRef } from "../model/finding.ts";
import type { AuditReport } from "../model/report.ts";
import type { Rule } from "../model/rule.ts";
import { toolHome } from "../tool-version.ts";
import { encodeForTerminal as encode, encodeWithin, linkable, relativeSegments } from "./encode.ts";
import { asBlockText, markdownLink, prose } from "./markdown-encode.ts";
import { marked, selectFindings } from "./select.ts";

const SCHEMA_URI =
  "https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json";

// The code host keeps 5,000 results of a run (read 2026-12-29):
// https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support-for-code-scanning
export const MAX_SARIF_RESULTS = 5_000;
// The longest full description the same page names.
const MAX_DESCRIPTION = 1024;

export const SARIF_LEVEL: Readonly<Record<Severity, "note" | "warning">> = {
  portable: "note",
  "needs-replacement": "note",
  "needs-redesign": "warning",
};

/** A kind of logical location the standard suggests, for each kind of subject. */
const LOGICAL_KIND: Readonly<Partial<Record<SubjectKind, string>>> = {
  schema: "namespace",
  column: "member",
  "column-default": "member",
  function: "function",
  type: "type",
  comment: "comment",
};

const NOTIFICATIONS = {
  "coverage-gap": "A part of the project was not read in full.",
  "input-not-scanned": "An input was not scanned.",
  "portable-left-out": "Portable findings are no ties and are left out.",
  "results-left-out": "Results past the limit of a run are left out.",
} as const;
type NotificationId = keyof typeof NOTIFICATIONS;

/** What `check` adds to the report: its comparison, and the pack's rules for the resolved entries. */
export interface SarifCheck {
  document: CheckDocument;
  rules: readonly Rule[];
}

type BaselineState = "new" | "updated" | "unchanged" | "absent";

type Entry =
  | { finding: Finding; state: BaselineState | undefined }
  | { resolved: FindingRef; state: "absent" };

interface RuleText {
  title: string;
  rationale: string;
  resolution: string;
  sources: SourceRef[];
  severity: Severity | undefined;
  tags: string[];
}

// SARIF 2.1.0 section 3.11.6: `[text](destination)` is an embedded link, whose literal brackets take
// a backslash; anywhere else in a message a bracket may stand unescaped.
const messageText = (text: string): string => {
  const encoded = encode(text);
  return encoded.includes("](") ? encoded.replace(/[[\]]/g, "\\$&") : encoded;
};

function states(check: CheckDocument | undefined): Map<string, BaselineState> {
  const map = new Map<string, BaselineState>();
  if (check === undefined) return map;
  for (const { id } of check.new) map.set(id, "new");
  for (const { id } of [...check.raised, ...check.pack_changed]) map.set(id, "updated");
  for (const { id } of check.unchanged) map.set(id, "unchanged");
  return map;
}

/** The results a run would hold, without its limit, in the report's order. */
function entries(report: AuditReport, check: SarifCheck | undefined): Entry[] {
  const portable = check?.document.fail_on === "portable";
  const state = states(check?.document);
  const listed = (severity: Severity | undefined): boolean => portable || severity !== "portable";
  const severities = new Map(check?.rules.map((rule) => [rule.id, rule.severity]));
  return [
    ...report.findings
      .filter((finding) => listed(finding.severity))
      .map((finding): Entry => ({ finding, state: state.get(finding.id) })),
    ...(check?.document.resolved ?? [])
      .filter((ref) => listed(severities.get(ref.rule_id)))
      .map((resolved): Entry => ({ resolved, state: "absent" })),
  ];
}

export function sarifLeftOut(report: AuditReport, check?: SarifCheck): number {
  return Math.max(0, entries(report, check).length - MAX_SARIF_RESULTS);
}

function ruleTexts(report: AuditReport, check: SarifCheck | undefined): Map<string, RuleText> {
  const texts = new Map<string, RuleText>();
  for (const rule of check?.rules ?? []) {
    const { id, title, rationale, resolution, sources, severity, area, tie_kind: kind } = rule;
    const tags = [area, severity, ...(kind === null ? [] : [kind])];
    texts.set(id, { title, rationale, resolution, sources, severity, tags });
  }
  // What the report says of a rule that fired wins over the pack: it carries the wording used.
  for (const { id, title, rationale, resolution } of report.rules) {
    const own = report.findings.filter((finding) => finding.rule_id === id);
    const sources = new Map<string, SourceRef>();
    for (const source of own.flatMap((finding) => finding.sources)) {
      sources.set(`${source.url} ${source.read}`, source);
    }
    const [first] = own;
    const tags = first
      ? [first.area, first.severity, ...(first.tie_kind === null ? [] : [first.tie_kind])]
      : [];
    const severity = first?.severity;
    texts.set(id, {
      title,
      rationale,
      resolution,
      sources: [...sources.values()],
      severity,
      tags,
    });
  }
  return texts;
}

const UNDESCRIBED = "The rule is not in the rule pack of this run.";

function ruleObject(id: string, text: RuleText | undefined): object {
  const title = text?.title ?? id;
  const rationale = text?.rationale ?? UNDESCRIBED;
  const resolution = text?.resolution ?? "";
  const sources = text?.sources ?? [];
  const uri = sources.find(({ url }) => linkable(url))?.url;
  const plain = [
    encode(rationale),
    ...(resolution === "" ? [] : [encode(resolution)]),
    ...sources.map(({ url, read }) => `${encode(url)} (read ${encode(read)})`),
  ];
  const markdown = [
    asBlockText(prose(rationale)),
    ...(resolution === "" ? [] : [asBlockText(prose(resolution))]),
    ...(sources.length === 0
      ? []
      : [
          sources
            .map(({ url, read }) => `- ${markdownLink(url, url)} (read ${prose(read)})`)
            .join("\n"),
        ]),
  ];
  return {
    id: encode(id),
    shortDescription: { text: encode(title) },
    fullDescription: { text: encodeWithin(rationale, MAX_DESCRIPTION) },
    help: { text: plain.join("\n\n"), markdown: markdown.join("\n\n") },
    ...(uri === undefined ? {} : { helpUri: uri }),
    defaultConfiguration: { level: SARIF_LEVEL[text?.severity ?? "needs-replacement"] },
    properties: { tags: (text?.tags ?? []).map(encode) },
  };
}

function unsuppressed(finding: Finding): Finding {
  const copy = { ...finding };
  delete copy.suppression;
  return copy;
}

function location(finding: Finding): object {
  const { location: at, subject } = finding;
  if (at.input !== "database") {
    const segments = relativeSegments(at.file);
    if (segments !== null) {
      // A configuration key has no recorded line, and the code host asks for one: the first stands in.
      const region =
        at.input === "code" ? { startLine: at.line, startColumn: at.column } : { startLine: 1 };
      return {
        physicalLocation: {
          artifactLocation: {
            uri: segments.map(encodeURIComponent).join("/"),
            uriBaseId: "%SRCROOT%",
          },
          region,
        },
      };
    }
  }
  return {
    logicalLocations: [
      {
        fullyQualifiedName: encode(subjectDisplay(subject)),
        kind: LOGICAL_KIND[subject.kind] ?? "resource",
      },
    ],
  };
}

const fingerprinted = (id: string): object => ({
  fingerprints: { "nightwell/v1": encode(id) },
  partialFingerprints: { primaryLocationLineHash: encode(id) },
});

function suppressions({ suppression }: Finding): object {
  if (suppression === undefined || suppression.expired) return {};
  return {
    suppressions: [
      {
        kind: suppression.by === "inline" ? "inSource" : "external",
        status: "accepted",
        justification: encode(suppression.reason),
      },
    ],
  };
}

/** The notifications: what was not read, and what the results leave out. */
function notifications(report: AuditReport, portable: number, leftOut: number): object[] {
  const ids = Object.keys(NOTIFICATIONS) as NotificationId[];
  const note = (id: NotificationId, level: "note" | "warning", text: string): object => ({
    descriptor: { id, index: ids.indexOf(id) },
    level,
    message: { text: messageText(text) },
  });
  return [
    ...report.coverage
      .filter((entry) => entry.status !== "complete")
      .map(({ query, status }) =>
        note("coverage-gap", "warning", `Coverage gap: ${query}, status ${status}.`),
      ),
    ...INPUTS.filter((input) => report.inputs[input] === "not-provided").map((input) =>
      note("input-not-scanned", "note", `The ${input} input was not scanned.`),
    ),
    ...(portable === 0
      ? []
      : [
          note(
            "portable-left-out",
            "note",
            `Portable findings are no ties and are left out: ${portable}.`,
          ),
        ]),
    ...(leftOut === 0
      ? []
      : [
          note(
            "results-left-out",
            "warning",
            `Results left out past the limit of ${MAX_SARIF_RESULTS} a run: ${leftOut}.`,
          ),
        ]),
  ];
}

/** The report as one SARIF run; with `check`, each result says how it stands to the baseline. */
export function renderSarif(report: AuditReport, check?: SarifCheck): string {
  const all = entries(report, check);
  const texts = ruleTexts(report, check);
  const ruleId = (entry: Entry): string =>
    "finding" in entry ? entry.finding.rule_id : entry.resolved.rule_id;
  const rank = (entry: Entry): number => {
    const severity =
      "finding" in entry ? entry.finding.severity : texts.get(ruleId(entry))?.severity;
    return severity === undefined ? -1 : SEVERITIES.indexOf(severity);
  };
  const fresh = (entry: Entry): number => (entry.state === "new" ? 1 : 0);
  // Only a run that must leave results out is reordered: the new, then the harder ties, stay.
  const kept =
    all.length <= MAX_SARIF_RESULTS
      ? all
      : [...all]
          .sort((a, b) => fresh(b) - fresh(a) || rank(b) - rank(a))
          .slice(0, MAX_SARIF_RESULTS);

  const ids = [...new Set(kept.map(ruleId))].sort(compareText);
  const index = new Map(ids.map((id, at) => [id, at]));

  // As the terminal counts them: what it lists apart and outside every total asks for review only,
  // suppressed or not.
  const { possible, experimental } = selectFindings({
    ...report,
    findings: report.findings.map(unsuppressed),
  });
  const apart = new Set([...possible, ...experimental].map((finding) => finding.id));
  const unfailing = new Set(check?.document.experimental_rules);
  const level = (review: boolean, severity: Severity | undefined): object =>
    review
      ? { kind: "review", level: "none" }
      : { level: SARIF_LEVEL[severity ?? "needs-replacement"] };

  const results = kept.map((entry) => {
    const rule = ruleId(entry);
    const head = { ruleId: encode(rule), ruleIndex: index.get(rule) };
    const state = entry.state === undefined ? {} : { baselineState: entry.state };
    if (!("finding" in entry)) {
      return {
        ...head,
        ...level(unfailing.has(rule), texts.get(rule)?.severity),
        ...state,
        message: { text: messageText(`Resolved: ${texts.get(rule)?.title ?? rule}`) },
        ...fingerprinted(entry.resolved.id),
      };
    }
    const { finding } = entry;
    return {
      ...head,
      ...level(apart.has(finding.id), finding.severity),
      ...state,
      message: { text: messageText(`${texts.get(rule)?.title ?? rule}: ${marked(finding)}`) },
      locations: [location(finding)],
      ...fingerprinted(finding.id),
      properties: { confidence: finding.confidence },
      ...suppressions(finding),
    };
  });

  const portable =
    check?.document.fail_on === "portable"
      ? 0
      : report.findings.filter((finding) => finding.severity === "portable").length;
  return canonicalJson({
    $schema: SCHEMA_URI,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: report.tool.name,
            semanticVersion: encode(report.tool.version),
            informationUri: toolHome(),
            rules: ids.map((id) => ruleObject(id, texts.get(id))),
            notifications: Object.entries(NOTIFICATIONS).map(([id, text]) => ({
              id,
              shortDescription: { text },
            })),
            properties: {
              packVersion: encode(report.pack.version),
              packDigest: encode(report.pack.digest),
            },
          },
        },
        columnKind: "utf16CodeUnits",
        invocations: [
          {
            executionSuccessful: true,
            toolExecutionNotifications: notifications(report, portable, all.length - kept.length),
          },
        ],
        results,
      },
    ],
  });
}
