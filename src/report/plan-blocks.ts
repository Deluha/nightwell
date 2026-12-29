// What the HTML report, the Markdown report and the Markdown plan say of a plan.
import type { Plan } from "../model/plan.ts";
import type { AuditReport } from "../model/report.ts";
import {
  codeInline,
  linkInline,
  say,
  sentences,
  textInline,
  type DocumentBlock,
  type Inline,
  type ListItem,
} from "./document.ts";
import {
  leftOut,
  missingInputs,
  NOT_ASSESSED_STEP,
  planLayers,
  shimEntries,
  UNKNOWN_STEP,
  type StepView,
} from "./plan-view.ts";

const item = (...content: Inline[]): ListItem => ({ content });

function stepItems({ step, shims, findings, after, options }: StepView): ListItem[] {
  const entries = shimEntries<Inline>(shims, codeInline, textInline);
  return [
    item(textInline(step.summary)),
    ...(step.assessed ? [] : [item(textInline(NOT_ASSESSED_STEP))]),
    ...(step.because.facts === "unknown" ? [item(textInline(UNKNOWN_STEP))] : []),
    ...(after.length === 0
      ? []
      : [
          {
            content: [textInline("After:")],
            items: after.map(({ title, shim }) =>
              shim === undefined
                ? item(textInline(title))
                : item(
                    textInline(`${title} (need not be kept: shim `),
                    codeInline(shim),
                    textInline(" stands in)"),
                  ),
            ),
          },
        ]),
    ...(findings.length === 0
      ? []
      : [
          {
            content: [textInline("Findings:")],
            items: findings.map(({ title, count, subjects }): ListItem => ({
              content: [codeInline(title), textInline(` (${count})`)],
              items: subjects.map(({ name, marks }) => item(codeInline(`${name}${marks}`))),
              subjects: true,
            })),
          },
        ]),
    ...(entries.length === 0
      ? []
      : [
          item(
            textInline("Interim shims: "),
            ...entries.flatMap((parts, at) => (at === 0 ? parts : [textInline(", "), ...parts])),
          ),
        ]),
    ...options.map(({ area, kinds }) => ({
      content: [textInline(`Options, ${area}:`)],
      items: kinds.map(({ title, entries: named }) =>
        item(
          textInline(`${title}: `),
          ...named.flatMap(({ name, url }, at) =>
            at === 0 ? [linkInline(name, url)] : [textInline(", "), linkInline(name, url)],
          ),
        ),
      ),
    })),
    ...(step.sources.length === 0
      ? []
      : [
          {
            content: [textInline("Sources:")],
            items: step.sources.map(({ url, read }) =>
              item(linkInline(url, url), textInline(` (read ${read})`)),
            ),
          },
        ]),
  ];
}

export function planBlocks(
  report: AuditReport,
  plan: Plan,
  level: 2 | 3,
): { missing: DocumentBlock[]; layers: DocumentBlock[]; leftOut: DocumentBlock } {
  return {
    missing: missingInputs(report).map(say),
    layers: planLayers(report, plan).flatMap(([layer, steps]): DocumentBlock[] => [
      { kind: "heading", level, title: [textInline(`Layer ${layer}`)] },
      {
        kind: "steps",
        steps: steps.map((view) => ({
          title: [textInline(view.step.title)],
          items: stepItems(view),
        })),
      },
    ]),
    leftOut: sentences(leftOut(report, plan)),
  };
}
