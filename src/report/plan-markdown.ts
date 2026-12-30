// The plan alone as a Markdown checklist.
import type { Plan } from "../model/plan.ts";
import { postureWarning } from "../model/posture.ts";
import type { AuditReport, RenderOptions } from "../model/report.ts";
import {
  codeInline,
  list,
  paragraph,
  say,
  sentences,
  textInline,
  type DocumentBlock,
} from "./document.ts";
import { markdownBlocks } from "./markdown.ts";
import { planBlocks } from "./plan-blocks.ts";
import { inputStates, LAYER_ORDER, NO_DESTINATION, shimsSentence } from "./plan-view.ts";
import { STATEMENTS, UNVERIFIED_TLS } from "./wording.ts";

function gapBlocks({ coverage }: AuditReport): DocumentBlock[] {
  const gaps = coverage.filter((entry) => entry.status !== "complete");
  if (gaps.length === 0) return [say("Coverage gaps: none")];
  return [
    say("Coverage gaps:"),
    list(
      gaps.map(({ query, status, rows, detail }) => ({
        content: [
          codeInline(query),
          textInline(` ${status}, rows ${rows}`),
          ...(detail === null ? [] : [textInline(" "), codeInline(detail)]),
        ],
      })),
    ),
  ];
}

/** The plan alone: the same text for the same report and options. */
export function renderPlanMarkdown(
  report: AuditReport,
  plan: Plan,
  options: RenderOptions = {},
): string {
  const posture = report.connecting_role === null ? null : postureWarning(report.connecting_role);
  const label = report.label === null ? [] : [textInline(", label "), codeInline(report.label)];
  const { missing, layers, leftOut } = planBlocks(report, plan, 2);
  const blocks = [
    paragraph(textInline("Nightwell plan, pack "), codeInline(report.pack.version), ...label),
    ...(report.tls === "unverified" ? [say(UNVERIFIED_TLS)] : []),
    ...(posture === null ? [] : [say(posture)]),
    list(
      inputStates(report).map(({ input, state }) => ({
        content: [textInline(`${input}: ${state}`)],
      })),
    ),
    ...missing,
    ...gapBlocks(report),
    sentences([...STATEMENTS, NO_DESTINATION, LAYER_ORDER, shimsSentence(plan)]),
    ...layers,
    leftOut,
  ];
  return `# Migration plan\n\n${markdownBlocks(blocks, options)}`;
}
