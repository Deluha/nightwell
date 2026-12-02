import { canonicalJson } from "../model/canonical.ts";
import type { OutputFormat } from "../model/enumerations.ts";
import type { AuditReport } from "../model/report.ts";

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type Renderer = (report: AuditReport, options: {}) => string;

const RENDERERS: Record<OutputFormat, Renderer> = {
  json: (report) => canonicalJson(report),
};

/** Renders a report in one output form; the options are for the forms that arrive with the other renderers. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export function render(report: AuditReport, format: OutputFormat, options: {} = {}): string {
  return RENDERERS[format](report, options);
}
