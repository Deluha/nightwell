// The plan as a Markdown checklist. A value of the scan stands in a code span, so it can make no link,
// image, HTML or mention; text of the shipped data is escaped (R10).
import type { Plan } from "../model/plan.ts";
import { postureWarning } from "../model/posture.ts";
import type { AuditReport, RenderOptions } from "../model/report.ts";
import { encodeForTerminal as encode } from "./encode.ts";
import {
  inputStates,
  LAYER_ORDER,
  leftOut,
  missingInputs,
  NO_DESTINATION,
  NOT_ASSESSED_STEP,
  planLayers,
  shimEntries,
  shimsSentence,
  SUBJECTS_LISTED,
  UNKNOWN_STEP,
  type StepView,
} from "./plan-view.ts";
import { STATEMENTS } from "./terminal.ts";

/** A code span whose fence is longer than any run of backticks in the value. */
function code(value: string): string {
  const text = encode(value);
  const longest = (text.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
  const fence = "`".repeat(longest + 1);
  // One space on each side is dropped again by the reader.
  const pad = text === "" || /^[` ]|[` ]$/.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

const prose = (text: string): string => encode(text).replace(/[\\`*_[\]<>#~!|@]/g, "\\$&");

/** A link only to an https address that holds nothing a link destination could be ended with. */
function linkable(url: string): boolean {
  return encode(url) === url && /^https:\/\/[^\s<>"'`]+$/.test(url) && URL.canParse(url);
}

const link = (name: string, url: string): string =>
  linkable(url) ? `[${prose(name)}](<${url}>)` : `${prose(name)} (${code(url)})`;

/** A rule's item, its subjects nested below it. */
function findingLines(
  { title, count, subjects }: StepView["findings"][number],
  verbose: boolean,
): string[] {
  const shown = verbose ? subjects : subjects.slice(0, SUBJECTS_LISTED.markdown);
  const rest = subjects.length - shown.length;
  return [
    `    - ${code(title)} (${count})`,
    ...shown.map(({ name, marks }) => `      - ${code(`${name}${marks}`)}`),
    ...(rest > 0 ? [`      - and ${rest} more not listed; --verbose lists all`] : []),
  ];
}

function stepLines(view: StepView, verbose: boolean): string[] {
  const { step, findings, after, options } = view;
  const shims = shimEntries(view.shims, code, prose);
  return [
    `- [ ] **${prose(step.title)}**`,
    `  - ${prose(step.summary)}`,
    ...(step.assessed ? [] : [`  - ${NOT_ASSESSED_STEP}`]),
    ...(step.because.facts === "unknown" ? [`  - ${UNKNOWN_STEP}`] : []),
    ...(after.length === 0
      ? []
      : [
          "  - After:",
          ...after.map(({ title, shim }) =>
            shim === undefined
              ? `    - ${prose(title)}`
              : `    - ${prose(title)} (need not be kept: shim ${code(shim)} stands in)`,
          ),
        ]),
    ...(findings.length === 0
      ? []
      : ["  - Findings:", ...findings.flatMap((group) => findingLines(group, verbose))]),
    ...(shims.length === 0 ? [] : [`  - Interim shims: ${shims.join(", ")}`]),
    ...options.flatMap(({ area, kinds }) => [
      `  - Options, ${prose(area)}:`,
      ...kinds.map(
        ({ title, entries }) =>
          `    - ${prose(title)}: ${entries.map(({ name, url }) => link(name, url)).join(", ")}`,
      ),
    ]),
    ...(step.sources.length === 0
      ? []
      : [
          "  - Sources:",
          ...step.sources.map(
            ({ url, read }) =>
              `    - ${linkable(url) ? `<${url}>` : code(url)} (read ${prose(read)})`,
          ),
        ]),
  ];
}

function gapLines({ coverage }: AuditReport): string[] {
  const gaps = coverage.filter((entry) => entry.status !== "complete");
  if (gaps.length === 0) return ["Coverage gaps: none"];
  return [
    "Coverage gaps:",
    "",
    ...gaps.map(({ query, status, rows, detail }) => {
      const more = detail === null ? "" : ` ${code(detail)}`;
      return `- ${code(query)} ${prose(status)}, rows ${rows}${more}`;
    }),
  ];
}

/** The plan alone: the same text for the same report and options. */
export function renderPlanMarkdown(
  report: AuditReport,
  plan: Plan,
  { verbose = false }: RenderOptions = {},
): string {
  const posture = report.connecting_role === null ? null : postureWarning(report.connecting_role);
  const label = report.label === null ? "" : `, label ${code(report.label)}`;
  const blocks = [
    ["# Migration plan"],
    [`Nightwell plan, pack ${code(report.pack.version)}${label}`],
    ...(report.tls === "unverified"
      ? [["TLS certificate verification was turned off for this scan."]]
      : []),
    ...(posture === null ? [] : [[prose(posture)]]),
    inputStates(report).map(({ input, state }) => `- ${prose(input)}: ${state}`),
    ...missingInputs(report).map((sentence) => [sentence]),
    gapLines(report),
    [...STATEMENTS, NO_DESTINATION, LAYER_ORDER, shimsSentence(plan)].map(
      (sentence) => `- ${sentence}`,
    ),
    ...planLayers(report, plan).flatMap(([layer, steps]) => [
      [`## Layer ${layer}`],
      steps.flatMap((view) => stepLines(view, verbose)),
    ]),
    leftOut(report, plan).map((text) => `- ${text}`),
  ];
  return `${blocks.map((block) => block.join("\n")).join("\n\n")}\n`;
}
