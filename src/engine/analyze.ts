import type { Deployment, ExposedSchemaSource, RuleWording } from "../model/enumerations.ts";
import { assertKnownRules, type AnalysisConfig } from "../model/config.ts";
import { NOT_ASSESSED, type AuditReport, type RuleSummary } from "../model/report.ts";
import { BUILT_IN_PACK_NAME, type Rule, type RulePack } from "../model/rule.ts";
import type { CatalogSnapshot, CoverageEntry } from "../model/snapshot.ts";
import { toolVersion } from "../tool-version.ts";
import { extractFacts } from "./facts.ts";
import { detectPlatform } from "./platform.ts";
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

function exposedSchemas(
  snapshot: CatalogSnapshot,
  pack: RulePack,
  options: { exposedSchemas?: readonly string[]; exposedSchemasSource?: "flag" | "config" },
): AuditReport["exposed_schemas"] {
  const platform = pack.manifest.platform;
  const fromSetting = settingValue(snapshot, platform.exposed_schemas_setting);
  const choice: [string[], ExposedSchemaSource] =
    options.exposedSchemas !== undefined
      ? [[...options.exposedSchemas], options.exposedSchemasSource ?? "flag"]
      : fromSetting !== null
        ? [fromSetting, "setting"]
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

/**
 * The facts of one snapshot, the rules of one pack over them, and the report that results. A
 * configuration switches rules off and marks suppressed findings; it throws a `ConfigurationError`
 * when it names a rule the pack lacks.
 */
export function analyze(
  snapshot: CatalogSnapshot,
  pack: RulePack,
  options: {
    exposedSchemas?: readonly string[];
    /** Where `exposedSchemas` came from: a flag (the default) or the configuration file. */
    exposedSchemasSource?: "flag" | "config";
    config?: AnalysisConfig;
  } = {},
): AuditReport {
  const configured = options.config;
  const settings = configured?.config;
  if (settings !== undefined) {
    assertKnownRules(
      settings,
      pack.rules.map((rule) => rule.id),
    );
  }
  const off = new Set((settings?.rules_off ?? []).map((entry) => entry.rule));
  const exposed = exposedSchemas(snapshot, pack, options);
  const { platform, inventory } = detectPlatform(snapshot, pack.manifest, pack.inventories);
  const admitted = new Set<string>();
  const facts = extractFacts(snapshot, {
    exposedSchemas: exposed.values,
    managedSchemas: pack.manifest.platform.managed_schemas,
    toolingSchemas: pack.manifest.platform.tooling_schemas,
    inventory: inventory ?? undefined,
    admitted,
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
  const findings = suppress(ran.findings, settings?.suppressions ?? [], configured?.today ?? "");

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
        pack:
          pack.external.find((entry) => entry.rule_ids.includes(rule.id))?.name ??
          BUILT_IN_PACK_NAME,
        ...(kept === undefined ? {} : { wording: kept }),
      };
    });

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
    created_at: snapshot.header.created_at,
    tls: snapshot.header.tls,
    connecting_role: snapshot.header.connecting_role,
    platform,
    inputs: {
      database: coverage.every((entry) => entry.status === "complete") ? "scanned" : "incomplete",
      code: "not-provided",
      "project-config": "not-provided",
    },
    exposed_schemas: exposed,
    coverage,
    rules,
    findings,
    not_assessed: [...NOT_ASSESSED],
  };
}
