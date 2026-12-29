import { assertKnownRules, type AnalysisConfig } from "../model/config.ts";
import type {
  Deployment,
  ExposedSchemaSource,
  InputStatus,
  RuleWording,
} from "../model/enumerations.ts";
import type { Finding } from "../model/finding.ts";
import type { PlanDefinition } from "../model/plan.ts";
import { NOT_ASSESSED, type AuditReport, type RuleSummary } from "../model/report.ts";
import { packNameOf, type Rule, type RulePack } from "../model/rule.ts";
import type { ScoreDefinition } from "../model/score.ts";
import type { CatalogSnapshot, CoverageEntry } from "../model/snapshot.ts";
import { computePlan, factTriggers, SHIMS_ASSUMED, type FactTriggers } from "../plan/compute.ts";
import { shippedPlanDefinition } from "../plan/load.ts";
import { computeScore, computeShares, type Shares } from "../score/compute.ts";
import { loadScoreDefinition } from "../score/load.ts";
import { loadShims } from "../shims/load.ts";
import { recogniseShims } from "../shims/recognise.ts";
import { markShims } from "../shims/select.ts";
import { toolVersion } from "../tool-version.ts";
import { extractFacts } from "./facts.ts";
import { detectPlatform, carriesSignature } from "./platform.ts";
import { runRules } from "./run.ts";
import { suppress } from "./suppress.ts";

/**
 * The exposed-schema list a collected setting holds, if its value was kept: the first role setting
 * of the snapshot's order, then the first database setting.
 */
function settingValue(snapshot: CatalogSnapshot, name: string): string[] | null {
  const settings = [
    ...snapshot.roles.flatMap((role) => role.settings),
    ...snapshot.database_settings,
  ];
  for (const setting of settings) {
    const [token, ...rest] = setting.value.tokens;
    if (setting.name !== name || token?.t !== "kept-string" || rest.length > 0) continue;
    const values = token.v
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value !== "");
    if (values.length > 0) return values;
  }
  return null;
}

export interface DeclaredHook {
  /** The rule whose findings on the routine are certain. */
  rule: string;
  schema: string;
  name: string;
}

/** What the project's configuration says that the analysis of the database uses. */
export interface ProjectFacts {
  exposedSchemas?: string[] | undefined;
  hooks: DeclaredHook[];
}

function exposedSchemas(
  snapshot: CatalogSnapshot,
  pack: RulePack,
  options: { exposedSchemas?: readonly string[]; exposedSchemasSource?: "flag" | "config" },
  project: ProjectFacts,
): NonNullable<AuditReport["exposed_schemas"]> {
  const platform = pack.manifest.platform;
  const fromSetting = settingValue(snapshot, platform.exposed_schemas_setting);
  const choice: [string[], ExposedSchemaSource] =
    options.exposedSchemas !== undefined
      ? [[...options.exposedSchemas], options.exposedSchemasSource ?? "flag"]
      : fromSetting !== null
        ? [fromSetting, "setting"]
        : project.exposedSchemas !== undefined
          ? [[...project.exposedSchemas], "project-config"]
          : [[...platform.exposed_schemas_default], "assumed"];
  return { values: choice[0], source: choice[1] };
}

/**
 * The rules as this report words them: a rule with a self-hosted override takes its tie kind,
 * message, sources and any rationale or resolution it gives when the deployment is self-hosted or
 * local; with any other deployment the hosted wording stays. `wording` names the choice per rule.
 */
function worded(
  rules: readonly Rule[],
  deployment: Deployment,
): { rules: Rule[]; wording: Map<string, RuleWording> } {
  const wording = new Map<string, RuleWording>();
  const result = rules.map((rule) => {
    const override = rule.self_hosted;
    if (override === undefined) return rule;
    if (deployment !== "self-hosted-or-local") {
      wording.set(rule.id, deployment === "unknown" ? "hosted-deployment-unknown" : "hosted");
      return rule;
    }
    wording.set(rule.id, "self-hosted");
    return {
      ...rule,
      tie_kind: override.tie_kind,
      message: override.message,
      rationale: override.rationale ?? rule.rationale,
      resolution: override.resolution ?? rule.resolution,
      sources: override.sources,
    };
  });
  return { rules: result, wording };
}

interface Options {
  exposedSchemas?: readonly string[];
  /** Where `exposedSchemas` came from: a flag (the default) or the configuration file. */
  exposedSchemasSource?: "flag" | "config";
  config?: AnalysisConfig;
}

/** What a report takes from the database: the only part that differs when none was given. */
type DatabasePart = Pick<
  AuditReport,
  | "created_at"
  | "tls"
  | "connecting_role"
  | "platform"
  | "exposed_schemas"
  | "coverage"
  | "rules"
  | "findings"
  | "installed_shims"
> & { status: InputStatus; shares: Shares; triggers: FactTriggers };

function withoutDatabase(plan: PlanDefinition): DatabasePart {
  return {
    // With no snapshot to take the time from, the report is dated by this run.
    created_at: new Date().toISOString(),
    tls: null,
    connecting_role: null,
    platform: null,
    exposed_schemas: null,
    coverage: [],
    rules: [],
    findings: [],
    status: "not-provided",
    shares: {},
    triggers: factTriggers(plan, null, "not-provided", []),
  };
}

/** A finding on a routine that a declared, enabled hook calls is certain: nothing else changes. */
function declared(findings: readonly Finding[], project: ProjectFacts): Finding[] {
  return findings.map((finding) =>
    project.hooks.some(
      ({ rule, schema, name }) =>
        finding.rule_id === rule &&
        finding.subject.schema === schema &&
        finding.subject.name === name,
    )
      ? { ...finding, confidence: "certain" }
      : finding,
  );
}

function fromDatabase(
  snapshot: CatalogSnapshot,
  pack: RulePack,
  options: Options,
  project: ProjectFacts,
  definition: ScoreDefinition,
  plan: PlanDefinition,
): DatabasePart {
  const configured = options.config;
  const settings = configured?.config;
  const off = new Set((settings?.rules_off ?? []).map((entry) => entry.rule));
  const exposed = exposedSchemas(snapshot, pack, options, project);
  const shims = loadShims();
  const recognised = recogniseShims(shims, snapshot);
  const { platform, inventory } = detectPlatform(
    snapshot,
    pack.manifest,
    pack.inventories,
    recognised.objects,
  );
  const admitted = new Set<string>();
  const facts = extractFacts(snapshot, {
    exposedSchemas: exposed.values,
    managedSchemas: pack.manifest.platform.managed_schemas,
    toolingSchemas: pack.manifest.platform.tooling_schemas,
    inventory: inventory ?? undefined,
    admitted,
    ...(carriesSignature(snapshot, pack.manifest) ? {} : { shimmed: recognised.objects }),
  });
  // An inventory that differs from the scan decided which objects are the platform's: what it let
  // through is stated no stronger than probable.
  const { rules: wordedRules, wording } = worded(pack.rules, platform.deployment);
  const ran = runRules(
    { ...pack, rules: wordedRules.filter((rule) => !off.has(rule.id)) },
    facts,
    platform.inventory === "differs" ? { subjects: admitted, ceiling: "probable" } : null,
  );
  const { capped } = ran;
  const findings = markShims(
    shims,
    snapshot,
    suppress(
      declared(ran.findings, project),
      settings?.suppressions ?? [],
      configured?.today ?? "",
    ),
    pack,
    inventory,
  );

  const coverage: CoverageEntry[] = [...snapshot.coverage];
  if (capped) {
    coverage.push({
      query: "closure",
      status: "limit-exceeded",
      rows: findings.length,
      detail: null,
    });
  }
  const fired = new Set(findings.map((finding) => finding.rule_id));
  const rules: RuleSummary[] = wordedRules
    .filter((rule) => fired.has(rule.id))
    .map((rule) => {
      const kept = wording.get(rule.id);
      return {
        id: rule.id,
        title: rule.title,
        status: rule.status,
        since: rule.since,
        rationale: rule.rationale,
        resolution: rule.resolution,
        component: rule.component,
        pack: packNameOf(pack, rule.id),
        ...(kept === undefined ? {} : { wording: kept }),
      };
    });

  const status = coverage.every((entry) => entry.status === "complete") ? "scanned" : "incomplete";

  return {
    created_at: snapshot.header.created_at,
    tls: snapshot.header.tls,
    connecting_role: snapshot.header.connecting_role,
    platform,
    exposed_schemas: exposed,
    coverage,
    rules,
    findings,
    ...(recognised.installed.length === 0 ? {} : { installed_shims: recognised.installed }),
    status,
    shares: computeShares(
      definition,
      facts,
      findings,
      rules,
      pack.manifest.platform.managed_schemas,
    ),
    triggers: factTriggers(plan, facts, status, pack.manifest.platform.managed_schemas),
  };
}

/**
 * The facts of one snapshot, the rules of one pack over them, and the report that results; with no
 * snapshot, the report that says no database was given. A configuration switches rules off and marks
 * suppressed findings; it throws a `ConfigurationError` when it names a rule the pack lacks.
 */
export function analyze(
  snapshot: CatalogSnapshot | null,
  pack: RulePack,
  options: Options = {},
): AuditReport {
  return analyzeWith(snapshot, pack, options, { hooks: [] });
}

/** `analyze` with what the project's own configuration declares; not part of the exported API. */
export function analyzeWith(
  snapshot: CatalogSnapshot | null,
  pack: RulePack,
  options: Options,
  project: ProjectFacts,
): AuditReport {
  const configured = options.config;
  const settings = configured?.config;
  if (settings !== undefined) {
    assertKnownRules(
      settings,
      pack.rules.map((rule) => rule.id),
    );
  }
  const definition = loadScoreDefinition();
  const plan = shippedPlanDefinition();
  const database =
    snapshot === null
      ? withoutDatabase(plan)
      : fromDatabase(snapshot, pack, options, project, definition, plan);
  const inputs: AuditReport["inputs"] = {
    database: database.status,
    code: "not-provided",
    "project-config": "not-provided",
  };

  return {
    schema_version: 1,
    tool: { name: "nightwell", version: toolVersion() },
    pack: {
      version: pack.manifest.pack_version,
      format_version: pack.manifest.pack_format_version,
      digest: pack.digest,
      external: pack.external.map(({ name, version, digest }) => ({ name, version, digest })),
    },
    label: null,
    config:
      configured === undefined
        ? null
        : {
            path: configured.path,
            digest: configured.digest,
            rules_off: (settings?.rules_off ?? []).map((entry) => ({
              id: entry.rule,
              reason: entry.reason,
            })),
          },
    created_at: database.created_at,
    tls: database.tls,
    connecting_role: database.connecting_role,
    platform: database.platform,
    inputs,
    code: null,
    exposed_schemas: database.exposed_schemas,
    coverage: database.coverage,
    rules: database.rules,
    findings: database.findings,
    score: computeScore(
      definition,
      { inputs, findings: database.findings, rules: database.rules },
      database.shares,
    ),
    plan: computePlan(
      plan,
      { findings: database.findings, rules: database.rules, facts: database.triggers },
      { shims: SHIMS_ASSUMED },
    ),
    not_assessed: [...NOT_ASSESSED],
    ...(database.installed_shims === undefined
      ? {}
      : { installed_shims: database.installed_shims }),
  };
}
