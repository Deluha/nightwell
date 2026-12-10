import type { ExposedSchemaSource } from "../model/enumerations.ts";
import { NOT_ASSESSED, type AuditReport, type RuleSummary } from "../model/report.ts";
import type { RulePack } from "../model/rule.ts";
import type { CatalogSnapshot, CoverageEntry } from "../model/snapshot.ts";
import { toolVersion } from "../tool-version.ts";
import { extractFacts } from "./facts.ts";
import { detectPlatform } from "./platform.ts";
import { runRules } from "./run.ts";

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
  options: { exposedSchemas?: readonly string[] },
): AuditReport["exposed_schemas"] {
  const platform = pack.manifest.platform;
  const fromSetting = settingValue(snapshot, platform.exposed_schemas_setting);
  const choice: [string[], ExposedSchemaSource] =
    options.exposedSchemas !== undefined
      ? [[...options.exposedSchemas], "flag"]
      : fromSetting !== null
        ? [fromSetting, "setting"]
        : [[...platform.exposed_schemas_default], "assumed"];
  return { values: choice[0], source: choice[1] };
}

/** The facts of one snapshot, the rules of one pack over them, and the report that results. */
export function analyze(
  snapshot: CatalogSnapshot,
  pack: RulePack,
  options: { exposedSchemas?: readonly string[] } = {},
): AuditReport {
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
  const { findings, capped } = runRules(
    pack,
    facts,
    platform.inventory === "differs" ? { subjects: admitted, ceiling: "probable" } : null,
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
  const rules: RuleSummary[] = pack.rules
    .filter((rule) => fired.has(rule.id))
    .map((rule) => ({
      id: rule.id,
      title: rule.title,
      status: rule.status,
      since: rule.since,
      rationale: rule.rationale,
      resolution: rule.resolution,
      component: rule.component,
    }));

  return {
    schema_version: 1,
    tool: { name: "nightwell", version: toolVersion() },
    pack: {
      version: pack.manifest.pack_version,
      format_version: pack.manifest.pack_format_version,
    },
    label: null,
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
