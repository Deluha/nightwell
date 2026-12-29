// The public API. Everything the package exports is listed here and pinned by docs/api-report.d.ts.
import { collectSnapshot as collect } from "./collect/collect.ts";
import type { TlsOptions } from "./collect/connection.ts";
import { collectorInputs, loadRulePack as loadPack } from "./engine/pack.ts";
import type { CatalogSnapshot } from "./model/snapshot.ts";
import type { RulePack } from "./model/rule.ts";
import { toolVersion } from "./tool-version.ts";

export { analyze } from "./engine/analyze.ts";
export { parseConfig, parseReport, parseSnapshot } from "./model/parse.ts";
export { render } from "./report/render.ts";

export type { TlsOptions } from "./collect/connection.ts";
export type {
  AnalysisConfig,
  Config,
  IdSuppression,
  ObjectSuppression,
  RuleSwitch,
  Suppression,
} from "./model/config.ts";
export { FEATURE_AREAS, type FeatureArea } from "./model/areas.ts";
export {
  AREA_SCORE_STATUSES,
  BANDS,
  CATEGORIES,
  CONFIDENCES,
  CONNECTION_FAILURES,
  COVERAGE_STATUSES,
  DEPLOYMENT_BASES,
  DEPLOYMENTS,
  ERROR_KINDS,
  EXPOSED_SCHEMA_SOURCES,
  FACT_SOURCES,
  INPUT_STATUSES,
  INSTALLED_SHIM_STATES,
  INPUTS,
  INVENTORY_STATES,
  MATCHER_KINDS,
  OUTPUT_FORMATS,
  RULE_STATUSES,
  RULE_WORDINGS,
  SEVERITIES,
  SUBJECT_KINDS,
  TARGETS,
  TIE_KINDS,
  TIE_SEVERITIES,
  TLS_STATES,
  type AreaScoreStatus,
  type Band,
  type Category,
  type Confidence,
  type ConnectionFailure,
  type CoverageStatus,
  type Deployment,
  type DeploymentBasis,
  type ErrorKind,
  type ExposedSchemaSource,
  type FactSource,
  type Input,
  type InputStatus,
  type InstalledShimState,
  type InventoryState,
  type MatcherKind,
  type OutputFormat,
  type RuleStatus,
  type RuleWording,
  type Severity,
  type SubjectKind,
  type Target,
  type TieKind,
  type TieSeverity,
  type TlsState,
} from "./model/enumerations.ts";
export {
  ConfigurationError,
  ConnectionError,
  DeadlineError,
  InputFormatError,
  NightwellError,
  RuntimeError,
  UsageError,
} from "./model/errors.ts";
export type { Fact, FactBase, FactKind, SubjectFacts } from "./model/facts.ts";
export type {
  DatabaseLocation,
  Evidence,
  Finding,
  FindingSuppression,
  Location,
  SourceRef,
  Subject,
} from "./model/finding.ts";
export type {
  AuditReport,
  ConfigReport,
  InstalledShim,
  PlatformReport,
  RenderOptions,
  RuleSummary,
} from "./model/report.ts";
export type { AreaScore, ConfidenceTies, Score, ScoreShare } from "./model/score.ts";
export type {
  FactsTrigger,
  OptionArea,
  OptionEntry,
  OptionGroup,
  OptionKind,
  Plan,
  PlanAfter,
  PlanBecause,
  PlanStep,
} from "./model/plan.ts";
export type { PlatformFingerprint, PlatformInventory } from "./model/inventory.ts";
export type {
  ConnectionRules,
  ExternalPackInfo,
  ExternalPackManifest,
  Matcher,
  PackManifest,
  Rule,
  RuleFile,
  RulePack,
  SelfHostedOverride,
  ValueSpec,
} from "./model/rule.ts";
export {
  CONSTRAINT_KINDS,
  DEFAULT_PRIVILEGE_OBJECT_TYPES,
  GRANT_TARGETS,
  LENGTH_BUCKETS,
  POLICY_COMMANDS,
  PRIVILEGE_TARGETS,
  RELATION_KINDS,
  REPLICA_IDENTITIES,
  ROUTINE_KINDS,
  TOKEN_TYPES,
  type CatalogSnapshot,
  type CoverageEntry,
  type Expression,
  type LengthBucket,
  type ObjectRef,
  type RedactionCounts,
  type RolePosture,
  type RoutineRef,
  type SnapshotHeader,
  type Token,
  type TokenType,
} from "./model/snapshot.ts";

/**
 * The built-in rule pack. `external` is the path of a directory holding an external pack's
 * `manifest.yaml` and rule files: its detection rules are added, and its name, version and digest
 * are listed in `RulePack.external`. A scan keeps and asks only for what the built-in pack names.
 */
export function loadRulePack(options: { external?: string } = {}): RulePack {
  return loadPack(undefined, options.external);
}

/**
 * Reads the catalogs of one database and returns the redacted snapshot. The pack decides which
 * strings, settings and roles the scan keeps or asks about.
 *
 * @param options.exposedSchemas Accepted for symmetry with `analyze`; collection does not use it.
 */
export function collectSnapshot(options: {
  connectionString: string;
  exposedSchemas?: readonly string[];
  deadlineMs?: number;
  signal?: AbortSignal;
  /** `ca` is PEM text that replaces the default trusted roots for this connection; `verify: false` turns certificate checks off. */
  tls?: TlsOptions;
}): Promise<CatalogSnapshot> {
  return collect({
    connectionString: options.connectionString,
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    ...collectorInputs(loadPack()),
    toolVersion: toolVersion(),
  });
}
