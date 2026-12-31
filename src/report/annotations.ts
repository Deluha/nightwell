// What `check` found, as the workflow commands a CI host reads from the log. A line is one escaped
// command; nothing read from outside the process stands anywhere else (R10).
// https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands (read 2026-12-29)
// https://github.com/actions/toolkit/blob/main/packages/core/src/command.ts (read 2026-12-29)
import type { CheckDocument } from "../model/baseline.ts";
import { SEVERITIES, type FailingClass } from "../model/enumerations.ts";
import type { Finding } from "../model/finding.ts";
import type { AuditReport } from "../model/report.ts";
import { encodeForTerminal as encode, relativeSegments } from "./encode.ts";
import { SARIF_LEVEL } from "./sarif.ts";
import { marked } from "./select.ts";

const MAX_LINES = 50;

const WORDS: Record<FailingClass, string> = {
  new: "New tie",
  raised: "Severity rose to the threshold",
  "pack-changed": "Changed by a rule pack the trusted ref does not have",
  "gate-changed": "Change to what decides the gate",
  "newly-skipped": "Newly skipped file",
};
const NEW_PORTABLE = "New portable finding, which is no tie";

const escapeData = (text: string): string =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (text: string): string =>
  escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

interface Annotation {
  command: "warning" | "notice";
  file?: string | undefined;
  line?: number;
  title: string;
  message: string;
}

function written({ command, file, line, title, message }: Annotation): string {
  const segments = file === undefined ? null : relativeSegments(file);
  const properties = [
    ...(segments === null ? [] : [`file=${escapeProperty(encode(segments.join("/")))}`]),
    ...(segments === null || line === undefined ? [] : [`line=${line}`]),
    `title=${escapeProperty(encode(title))}`,
  ];
  return `::${command} ${properties.join(",")}::${escapeData(encode(message))}`;
}

/** One line for each thing that failed the gate, then one that counts them. */
export function renderAnnotations(report: AuditReport, check: CheckDocument): string {
  const titles = new Map(report.rules.map((rule) => [rule.id, rule.title]));
  const experimental = new Set(check.experimental_rules);
  const failing = new Set(check.failing);
  const threshold = SEVERITIES.indexOf(check.fail_on);
  const found = (name: FailingClass, findings: readonly Finding[]): Annotation[] =>
    (failing.has(name) ? findings : [])
      .filter((finding) => SEVERITIES.indexOf(finding.severity) >= threshold)
      .filter((finding) => !experimental.has(finding.rule_id))
      .map((finding) => {
        const { location, rule_id: rule, severity, id } = finding;
        const words = name === "new" && severity === "portable" ? NEW_PORTABLE : WORDS[name];
        return {
          command: SARIF_LEVEL[severity] === "warning" ? "warning" : "notice",
          ...(location.input === "database" ? {} : { file: location.file }),
          ...(location.input === "code" ? { line: location.line } : {}),
          title: titles.get(rule) ?? rule,
          message: `${words}: ${marked(finding)} (${rule}, ${id})`,
        };
      });
  const skipped: Annotation[] = (failing.has("newly-skipped") ? check.newly_skipped : []).map(
    ({ path, reason, commit }) => ({
      command: "warning",
      file: path,
      title: WORDS["newly-skipped"],
      message: `${WORDS["newly-skipped"]}: ${path} (${reason}${commit === undefined ? "" : ` at ${commit}`})`,
    }),
  );
  const changed: Annotation[] = (failing.has("gate-changed") ? check.gate_changed : []).map(
    ({ change, detail }) => ({
      command: "warning",
      title: WORDS["gate-changed"],
      message: `${WORDS["gate-changed"]}: ${change}${detail === null ? "" : ` ${detail}`}`,
    }),
  );
  const all = [
    ...found("new", check.new),
    ...found("raised", check.raised),
    ...found("pack-changed", check.pack_changed),
    ...skipped,
    ...changed,
  ];
  const lines = all.slice(0, MAX_LINES).map(written);
  const more = all.length - lines.length;
  const summary = `nightwell check ${check.result}, annotations ${lines.length}${more > 0 ? `, and ${more} more not shown` : ""}.`;
  return `${[...lines, summary].join("\n")}\n`;
}
