// The report as Markdown: the same sections as the HTML form, from the same document.
import type { AuditReport, RenderOptions } from "../model/report.ts";
import {
  textInline,
  type DocumentBlock,
  type Inline,
  type ListItem,
  type Phrase,
  type TableModel,
} from "./document.ts";
import { asBlockText, codeSpan, markdownLink, prose } from "./markdown-encode.ts";
import { SUBJECTS_LISTED } from "./plan-view.ts";
import { documentOf } from "./sections.ts";

function inline(part: Inline): string {
  if (part.kind === "link") return markdownLink(part.label, part.url);
  return part.kind === "code" ? codeSpan(part.value) : prose(part.value);
}

const phrase = (parts: Phrase): string => parts.map(inline).join("");

const leftOver = (count: number): string => `and ${count} more not listed; --verbose lists all`;

// A blank line where content belongs changes what stands around it: a marker alone under a line is
// read as a heading underline, and `****` as a rule. This stands in its place, so that no item goes
// missing unseen; only a paragraph is left out.
const BLANK = "(empty)";

/** The text of a heading or of a bold line, which white space at either end would undo. */
const titled = (parts: Phrase): string => phrase(parts).trim() || BLANK;

function itemLines(items: readonly ListItem[], depth: number, verbose: boolean): string[] {
  const indent = "  ".repeat(depth);
  return items.flatMap(({ content, items: below = [], subjects }) => {
    const shown = subjects === true && !verbose ? below.slice(0, SUBJECTS_LISTED.markdown) : below;
    const rest = below.length - shown.length;
    const text = phrase(content);
    return [
      `${indent}- ${text.trim() === "" ? BLANK : asBlockText(text)}`,
      ...itemLines(shown, depth + 1, verbose),
      ...(rest > 0 ? [`${indent}  - ${leftOver(rest)}`] : []),
    ];
  });
}

/** A `|` of a value must not end its cell: one that no backslash escapes yet gets one. */
const cell = (parts: Phrase): string =>
  // Each run of backslashes is taken whole, with the `|` after it, so the scan stays linear.
  phrase(parts).replace(/\\+\|?|\|/g, (found) =>
    !found.endsWith("|") || found.length % 2 === 0 ? found : `${found.slice(0, -1)}\\|`,
  );

function tableLines({ head, rows, numeric }: TableModel): string[] {
  const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
  return [
    line(head.map(prose)),
    line(head.map((_, column) => (numeric.includes(column) ? "---:" : "---"))),
    ...rows.map(({ cells }) => line(cells.map(cell))),
  ];
}

/** The block as one or more pieces, which a blank line separates. */
function pieces(block: DocumentBlock, verbose: boolean): string[] {
  switch (block.kind) {
    case "paragraph": {
      const text = phrase(block.content);
      return text.trim() === "" ? [] : [asBlockText(text)];
    }
    case "list":
      return [itemLines(block.items, 0, verbose).join("\n")];
    case "table":
      return [`**${titled(block.table.caption)}**`, tableLines(block.table).join("\n")];
    case "heading":
      return [`${"#".repeat(block.level)} ${titled(block.title)}`];
    case "group": {
      const { rows } = block.table;
      const shown = verbose ? rows : rows.slice(0, SUBJECTS_LISTED.markdown);
      const rest = rows.length - shown.length;
      return [
        `#### ${titled(block.title)}`,
        itemLines(block.facts, 0, verbose).join("\n"),
        tableLines({ ...block.table, rows: shown }).join("\n"),
        ...(rest > 0 ? [leftOver(rest)] : []),
      ];
    }
    case "steps":
      return [
        block.steps
          .flatMap(({ title, items }) => [
            `- [ ] **${titled(title)}**`,
            ...itemLines(items, 1, verbose),
          ])
          .join("\n"),
      ];
  }
}

export const markdownBlocks = (
  blocks: readonly DocumentBlock[],
  { verbose = false }: RenderOptions,
): string => `${blocks.flatMap((block) => pieces(block, verbose)).join("\n\n")}\n`;

/** The whole report: the same text for the same report and options. */
export function renderMarkdown(report: AuditReport, options: RenderOptions): string {
  const { title, intro, sections } = documentOf(report);
  const blocks = sections.flatMap((section): DocumentBlock[] => [
    { kind: "heading", level: 2, title: [textInline(section.title)] },
    ...section.blocks,
  ]);
  return `# ${prose(title)}\n\n${markdownBlocks([...intro, ...blocks], options)}`;
}
