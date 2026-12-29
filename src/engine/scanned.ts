// The report of one run: what the database part and the scan of the project say together. The CLI and
// the builder of the checkers' input both take it from here.
import type { Scan } from "../codescan/scan.ts";
import type { AnalysisConfig } from "../model/config.ts";
import type { AuditReport } from "../model/report.ts";
import type { CodePack, RulePack } from "../model/rule.ts";
import type { CatalogSnapshot } from "../model/snapshot.ts";
import { analyze, analyzeWith } from "./analyze.ts";
import { joinCode, type DirectiveNote } from "./code.ts";
import { projectFacts } from "./project-config.ts";
import { mayBeShown } from "./shown.ts";
import { computePlan, factTriggersOf, SHIMS_ASSUMED } from "../plan/compute.ts";
import { shippedPlanDefinition } from "../plan/load.ts";
import { computeScore, sharesOf } from "../score/compute.ts";
import { loadScoreDefinition } from "../score/load.ts";

export interface ScannedOptions {
  label: AuditReport["label"];
  exposedSchemas?: readonly string[];
  exposedSchemasSource?: "flag" | "config";
  config?: AnalysisConfig;
  /** Whether inline directives suppress. */
  inline: boolean;
  /** Whether the plan assumes interim shims; by default it does. */
  shims?: boolean;
  check?: () => void;
  /** The analysis of a run whose project configuration declares nothing. */
  analyze?: typeof analyze;
  /** Called with the analysis before the code and configuration rules are matched. */
  analysed?: (analysis: AuditReport) => void;
}

export async function scannedReport(
  snapshot: CatalogSnapshot | null,
  pack: RulePack,
  code: CodePack,
  scan: Scan,
  options: ScannedOptions,
): Promise<{ report: AuditReport; notes: DirectiveNote[]; ignored: number }> {
  const { exposedSchemas, exposedSchemasSource, config } = options;
  const refuses = (text: string): boolean => !mayBeShown(text, code.key_shapes);
  const project = projectFacts(scan.projectConfig.files, code, refuses);
  const analysisOptions = {
    ...(exposedSchemas === undefined ? {} : { exposedSchemas }),
    ...(exposedSchemasSource === undefined ? {} : { exposedSchemasSource }),
    ...(config === undefined ? {} : { config }),
  };
  const analysis =
    project.exposedSchemas === undefined && project.hooks.length === 0
      ? (options.analyze ?? analyze)(snapshot, pack, analysisOptions)
      : analyzeWith(snapshot, pack, analysisOptions, project);
  options.analysed?.(analysis);
  const scanned: AuditReport = {
    ...analysis,
    label: options.label,
    inputs: { ...analysis.inputs, code: scan.status, "project-config": scan.projectConfig.status },
    code: scan.code,
    coverage: [...analysis.coverage, ...scan.coverage, ...scan.projectConfig.coverage],
  };
  const joined = await joinCode(scanned, pack, scan, {
    ...(config === undefined ? {} : { config }),
    inline: options.inline,
    refuses,
    ...(options.check === undefined ? {} : { check: options.check }),
    ...(snapshot === null ? {} : { database: { snapshot, pack: code } }),
  });
  // Scored again over what the files added; they change no share, which is of database objects.
  const score = computeScore(loadScoreDefinition(), joined.report, sharesOf(analysis.score));
  // Planned again over the joined findings; the files state no fact about a database object.
  const plan = computePlan(
    shippedPlanDefinition(),
    { ...joined.report, facts: factTriggersOf(analysis.plan) },
    { shims: options.shims ?? SHIMS_ASSUMED },
  );
  return { ...joined, report: { ...joined.report, score, plan } };
}
