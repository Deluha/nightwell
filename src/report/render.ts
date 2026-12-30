import { canonicalJson } from "../model/canonical.ts";
import type { OutputFormat } from "../model/enumerations.ts";
import type { AuditReport, RenderOptions } from "../model/report.ts";
import { renderHtml } from "./html.ts";
import { renderMarkdown } from "./markdown.ts";
import { renderSarif } from "./sarif.ts";
import { renderTerminal } from "./terminal.ts";

type Renderer = (report: AuditReport, options: RenderOptions) => string;

const RENDERERS: Record<OutputFormat, Renderer> = {
  terminal: renderTerminal,
  json: (report) => canonicalJson(report),
  markdown: renderMarkdown,
  html: renderHtml,
  sarif: (report) => renderSarif(report),
};

/** Renders a report in one output form; the JSON and SARIF forms ignore the options. */
export function render(
  report: AuditReport,
  format: OutputFormat,
  options: RenderOptions = {},
): string {
  return RENDERERS[format](report, options);
}
