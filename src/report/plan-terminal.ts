// The plan for a terminal. Every text of the report is encoded before it is printed (R10).
import type { Plan } from "../model/plan.ts";
import { postureWarning } from "../model/posture.ts";
import type { AuditReport, RenderOptions } from "../model/report.ts";
import { paint } from "./ansi.ts";
import { encodeForTerminal as encode, encodeWithin, encodeWithinMiddle } from "./encode.ts";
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
import { coverage, wrap } from "./terminal.ts";
import { STATEMENTS, UNVERIFIED_TLS } from "./wording.ts";

const DEFAULT_WIDTH = 100;
const MIN_WIDTH = 80;
const STEP = "  ";
const BODY = "    ";
const ITEM = "      ";

interface Context {
  color: boolean;
  verbose: boolean;
  width: number;
}

const paragraph = (text: string, indent: string, width: number): string[] =>
  wrap(text.split(" ").map(encode), "", indent, width);

/** A list after a label; its later lines are indented further. */
function labelled(label: string, items: readonly string[], separator: string, width: number) {
  const room = width - ITEM.length;
  // An item too long for a line of its own is broken between its words.
  const pieces = items.flatMap((item, at) => {
    const piece = `${at === 0 ? `${label} ` : ""}${item}${at < items.length - 1 ? separator : ""}`;
    return piece.length <= room ? [piece] : piece.split(" ");
  });
  const [first = "", ...rest] = wrap(pieces, "", "", room);
  return [`${BODY}${first}`, ...rest.map((line) => `${ITEM}${line}`)];
}

function findingLines(
  { title, count, subjects }: StepView["findings"][number],
  { verbose, width }: Context,
): string[] {
  const room = width - ITEM.length - 2;
  const shown = verbose ? subjects : subjects.slice(0, SUBJECTS_LISTED.terminal);
  const rest = subjects.length - shown.length;
  const cut = shown.map(
    ({ name, tail, marks }) => `${encodeWithinMiddle(name, room - 1 - marks.length, tail)}${marks}`,
  );
  if (rest > 0) cut.push(`and ${rest} more not listed`);
  return [
    `${ITEM}${encodeWithin(title, room - count.length - 3)} (${count})`,
    ...wrap(cut, ",", `${ITEM}  `, width),
  ];
}

function stepLines(view: StepView, context: Context): string[] {
  const { step, shims, findings, after, options } = view;
  const { width } = context;
  const comesAfter = after.map(({ title, shim }) =>
    shim === undefined
      ? encode(title)
      : `${encode(title)} (need not be kept: shim ${encode(shim)} stands in)`,
  );
  return [
    ...wrap(step.title.split(" ").map(encode), "", STEP, width),
    ...paragraph(step.summary, BODY, width),
    ...(step.assessed ? [] : paragraph(NOT_ASSESSED_STEP, BODY, width)),
    ...(step.because.facts === "unknown" ? paragraph(UNKNOWN_STEP, BODY, width) : []),
    ...(comesAfter.length === 0 ? [] : labelled("After:", comesAfter, ";", width)),
    ...(findings.length === 0
      ? []
      : [`${BODY}Findings`, ...findings.flatMap((group) => findingLines(group, context))]),
    ...(shims.length === 0
      ? []
      : labelled(
          "Interim shims:",
          shimEntries(shims, encode, encode).map((parts) => parts.join("")),
          ",",
          width,
        )),
    ...options.flatMap(({ area, kinds }) => [
      `${BODY}Options, ${encode(area)}`,
      ...kinds.flatMap(({ title, entries }) => {
        const names = entries.map(({ name }) => encode(name));
        const items = [`${encode(title)}: ${names[0] ?? ""}`, ...names.slice(1)];
        return wrap(items, ",", ITEM, width);
      }),
    ]),
  ];
}

/** The plan alone: the same text for the same report and options. */
export function renderPlanTerminal(
  report: AuditReport,
  plan: Plan,
  options: RenderOptions = {},
): string {
  const context: Context = {
    color: options.color ?? false,
    verbose: options.verbose ?? false,
    width: Math.max(MIN_WIDTH, options.width ?? DEFAULT_WIDTH),
  };
  const { width, color } = context;
  const base = `Nightwell plan · pack ${encode(report.pack.version)}`;
  const label =
    report.label === null
      ? ""
      : ` · label: ${encodeWithin(report.label, Math.max(10, width - base.length - 10))}`;
  const posture = report.connecting_role === null ? null : postureWarning(report.connecting_role);
  const warnings = [
    ...(report.tls === "unverified" ? [UNVERIFIED_TLS] : []),
    ...(posture === null ? [] : [posture]),
  ];
  const states = inputStates(report).map(
    ({ input, state }) => `${encode(input).replaceAll("-", " ")}: ${state}`,
  );
  const layers = planLayers(report, plan);
  const cut =
    !context.verbose &&
    layers.some(([, steps]) =>
      steps.some(({ findings }) =>
        findings.some(({ subjects }) => subjects.length > SUBJECTS_LISTED.terminal),
      ),
    );
  const sections = [
    [
      paint(`${base}${label}`, "bold", color),
      ...warnings.flatMap((text) =>
        paragraph(text, "", width).map((line) => paint(line, "yellow", color)),
      ),
      `Inputs    ${states.join("   ")}`,
      ...missingInputs(report).flatMap((text) => paragraph(text, "", width)),
      ...coverage({ report, width }),
    ],
    [
      ...wrap(STATEMENTS, "", "", width),
      NO_DESTINATION,
      LAYER_ORDER,
      ...paragraph(shimsSentence(plan), "", width),
    ],
    ...layers.map(([layer, steps]) => [
      paint(`Layer ${layer}`, "bold", color),
      ...steps.flatMap((view) => stepLines(view, context)),
    ]),
    [
      ...leftOut(report, plan).flatMap((text) => paragraph(text, "", width)),
      ...(cut ? ["--verbose lists every finding."] : []),
    ],
  ];
  return `${sections.map((section) => section.join("\n")).join("\n\n")}\n`;
}
