// The report as one self-contained HTML page: nothing is loaded, and every value is encoded (R10).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AuditReport } from "../model/report.ts";
import type { DocumentBlock, Inline, ListItem, Phrase, TableRow, TableModel } from "./document.ts";
import { encodeForHtml as encode, linkable } from "./encode.ts";
import { documentOf, presentFacets } from "./sections.ts";
import { spaced, STATEMENTS } from "./wording.ts";

const DIRECTORY = new URL("../../data/report/", import.meta.url);

/** A static file as it stands in the page; a browser hashes it with LF line ends. */
const asset = (name: string): string =>
  readFileSync(fileURLToPath(new URL(name, DIRECTORY)), "utf8").replaceAll("\r\n", "\n");

const hash = (content: string): string =>
  `'sha256-${createHash("sha256").update(content).digest("base64")}'`;

function inline(part: Inline): string {
  if (part.kind === "text") return encode(part.value);
  if (part.kind === "code") return `<code>${encode(part.value)}</code>`;
  const { label, url } = part;
  const shown = label === url ? `<code>${encode(url)}</code>` : encode(label);
  if (linkable(url)) {
    return `<a href="${encode(url)}" rel="noreferrer noopener">${shown}</a>`;
  }
  return label === url ? shown : `${shown} (<code>${encode(url)}</code>)`;
}

const phrase = (parts: Phrase): string => parts.map(inline).join("");

function itemList(items: readonly ListItem[]): string {
  const entries = items.map(({ content, items: below = [] }) => {
    const nested = below.length === 0 ? "" : itemList(below);
    return `<li>${phrase(content)}${nested}</li>`;
  });
  return `<ul>\n${entries.join("\n")}\n</ul>`;
}

/** Ids are this page's own: none is built from the report. */
interface Page {
  captions: number;
}

function row({ cells, facets }: TableRow, numeric: readonly number[]): string {
  const data =
    facets === undefined
      ? ""
      : ` data-area="${encode(facets.area)}" data-severity="${encode(facets.severity)}" data-confidence="${encode(facets.confidence)}" data-tie-kind="${encode(facets.tieKind ?? "none")}"`;
  const body = cells.map((cell, column) => {
    const [tag, scope] = column === 0 ? ["th", ' scope="row"'] : ["td", ""];
    const number = numeric.includes(column) ? ' class="number"' : "";
    return `<${tag}${scope}${number}>${phrase(cell)}</${tag}>`;
  });
  return `<tr${data}>${body.join("")}</tr>`;
}

function table({ caption, head, rows, numeric }: TableModel, page: Page): string {
  page.captions += 1;
  const id = `caption-${page.captions}`;
  const heads = head.map((title) => `<th scope="col">${encode(title)}</th>`);
  return [
    `<div class="scroll" role="region" aria-labelledby="${id}" tabindex="0">`,
    "<table>",
    `<caption id="${id}">${phrase(caption)}</caption>`,
    `<thead><tr>${heads.join("")}</tr></thead>`,
    "<tbody>",
    ...rows.map((entry) => row(entry, numeric)),
    "</tbody>",
    "</table>",
    "</div>",
  ].join("\n");
}

const heading = (level: number, title: Phrase): string => `<h${level}>${phrase(title)}</h${level}>`;

function block(entry: DocumentBlock, page: Page): string {
  switch (entry.kind) {
    case "paragraph": {
      const warning = entry.warning === true ? ' class="warning"' : "";
      return `<p${warning}>${phrase(entry.content)}</p>`;
    }
    case "list":
      return itemList(entry.items);
    case "table":
      return table(entry.table, page);
    case "heading":
      return heading(entry.level, entry.title);
    case "group":
      return [
        '<section class="group">',
        heading(4, entry.title),
        itemList(entry.facts),
        table(entry.table, page),
        "</section>",
      ].join("\n");
    case "steps":
      return entry.steps
        .map(({ title, items }) =>
          ['<section class="step">', heading(4, title), itemList(items), "</section>"].join("\n"),
        )
        .join("\n");
  }
}

/** Hidden until the script shows them; absent when there is no finding to filter. */
function filters(blocks: readonly DocumentBlock[]): string[] {
  const rows = blocks.flatMap((entry) => (entry.kind === "group" ? entry.table.rows : []));
  if (rows.length === 0) return [];
  const selects = presentFacets(rows).map(({ name, label, values }) => {
    const options = values.map(
      (value) => `<option value="${encode(value)}">${encode(spaced(value))}</option>`,
    );
    return [
      "<div>",
      `<label for="filter-${name}">${label}</label>`,
      `<select id="filter-${name}" name="${name}">`,
      '<option value="">All</option>',
      ...options,
      "</select>",
      "</div>",
    ].join("\n");
  });
  return [
    [
      '<div class="filters" hidden>',
      ...selects,
      '<button type="button">Reset filters</button>',
      `<p class="shown" aria-live="polite">Showing ${rows.length} of ${rows.length} findings</p>`,
      "<p>The filters change the findings listed here only: the counts in the summary and scores stay as they are.</p>",
      "</div>",
    ].join("\n"),
  ];
}

/** The whole report: the same text for the same report. */
export function renderHtml(report: AuditReport): string {
  const { title, intro, sections } = documentOf(report);
  const css = asset("report.css");
  const script = asset("report.js");
  const policy = `default-src 'none'; style-src ${hash(css)}; script-src ${hash(script)}; base-uri 'none'; form-action 'none'`;
  const page: Page = { captions: 0 };
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
    '<meta name="referrer" content="no-referrer">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${encode(title)}</title>`,
    `<style>${css}</style>`,
    "</head>",
    "<body>",
    '<a class="skip" href="#main">Skip to the report</a>',
    "<header>",
    `<h1>${encode(title)}</h1>`,
    ...intro.map((entry) => block(entry, page)),
    "</header>",
    '<nav aria-label="Contents">',
    "<ul>",
    ...sections.map(({ id, title: name }) => `<li><a href="#${id}">${encode(name)}</a></li>`),
    "</ul>",
    "</nav>",
    '<main id="main" tabindex="-1">',
    ...sections.flatMap(({ id, title: name, blocks }) => [
      `<section id="${id}" aria-labelledby="${id}-title">`,
      `<h2 id="${id}-title">${encode(name)}</h2>`,
      ...(id === "findings" ? filters(blocks) : []),
      ...blocks.map((entry) => block(entry, page)),
      "</section>",
    ]),
    "</main>",
    "<footer>",
    ...STATEMENTS.map((sentence) => `<p>${encode(sentence)}</p>`),
    "</footer>",
    `<script>${script}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
