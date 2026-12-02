import { canonicalJson } from "../model/canonical.ts";
import type { OutputFormat } from "../model/enumerations.ts";
import type { AuditReport, RenderOptions } from "../model/report.ts";
import { renderTerminal } from "./terminal.ts";

type Renderer = (report: AuditReport, options: RenderOptions) => string;

const RENDERERS: Record<OutputFormat, Renderer> = {
  terminal: renderTerminal,
  json: (report) => canonicalJson(report),
};

/** Renders a report in one output form; the JSON form ignores the options. */
export function render(
  report: AuditReport,
  format: OutputFormat,
  options: RenderOptions = {},
): string {
  return RENDERERS[format](report, options);
}
