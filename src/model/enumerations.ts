// Every closed list of the model, defined once here and imported everywhere (R6). The feature areas
// live in areas.ts.
export const SEVERITIES = ["portable", "needs-replacement", "needs-redesign"] as const;
export type Severity = (typeof SEVERITIES)[number];
export type TieSeverity = Exclude<Severity, "portable">;
/** The severities that are ties, in the order of the severities. */
export const TIE_SEVERITIES: readonly TieSeverity[] = SEVERITIES.filter(
  (severity) => severity !== "portable",
);

export const CONFIDENCES = ["certain", "probable", "possible"] as const;
export type Confidence = (typeof CONFIDENCES)[number];
/** 0 is the strongest; a lower rank is a stronger confidence. */
export function confidenceRank(confidence: Confidence): number {
  return CONFIDENCES.indexOf(confidence);
}

export const TARGETS = ["static", "dynamic", "unknown"] as const;
export type Target = (typeof TARGETS)[number];

export const TIE_KINDS = ["postgres-extension", "open-source-service", "hosted-platform"] as const;
export type TieKind = (typeof TIE_KINDS)[number];

export const CATEGORIES = [
  "function-call",
  "role-reference",
  "object-reference",
  "policy-on-platform-table",
  "publication",
  "extension",
  "outbound-request",
  "api-exposure",
  "role-setting",
  "client-creation",
  "sdk-call",
  "superseded-package",
  "environment-variable",
  "gateway-request",
  "data-access-path",
  "generated-artefact",
  "project-config",
  "edge-function",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** The categories of a tie a caller inherits from the function it calls; no other tie spreads. */
export const PROPAGATING_CATEGORIES = [
  "function-call",
  "outbound-request",
  "object-reference",
] as const satisfies readonly Category[];

// In the order of their strength: the database's sources, then those of the code.
export const FACT_SOURCES = [
  "catalog-dependency",
  "token-stream",
  "transitive",
  "data-flow",
  "type-annotation",
  "framework-convention",
  "call-shape",
  "literal",
  "config-file",
] as const;
export type FactSource = (typeof FACT_SOURCES)[number];

export const RULE_STATUSES = ["experimental", "stable", "deprecated"] as const;
export type RuleStatus = (typeof RULE_STATUSES)[number];

export const INPUT_STATUSES = ["scanned", "not-provided", "incomplete"] as const;
export type InputStatus = (typeof INPUT_STATUSES)[number];

export const INPUTS = ["database", "code", "project-config"] as const;
export type Input = (typeof INPUTS)[number];

export const COVERAGE_STATUSES = [
  "complete",
  "relation-absent",
  "no-privilege",
  "row-filtered",
  "partial",
  "limit-exceeded",
  "lock-timeout",
  "unsupported-language",
  "parse-failed",
] as const;
export type CoverageStatus = (typeof COVERAGE_STATUSES)[number];

export const EXPOSED_SCHEMA_SOURCES = [
  "flag",
  "config",
  "setting",
  "project-config",
  "assumed",
] as const;
export type ExposedSchemaSource = (typeof EXPOSED_SCHEMA_SOURCES)[number];

// What a finding or a dependency can name: database objects (`function` is the routine kind) and
// `code-call`, a call in the project's code.
export const SUBJECT_KINDS = [
  "schema",
  "table",
  "column",
  "column-default",
  "constraint",
  "index",
  "policy",
  "rls",
  "function",
  "trigger",
  "view",
  "materialized-view",
  "grant",
  "default-privilege",
  "extension",
  "publication",
  "publication-table",
  "replica-identity",
  "role-setting",
  "cron-job",
  "vault-secret",
  "queue",
  "foreign-server",
  "user-mapping",
  "foreign-table",
  "bucket",
  "comment",
  "operator",
  "role",
  "event-trigger",
  "type",
  "security-label",
  "code-call",
  "code-import",
  "code-literal",
  "environment-name",
  "source-file",
  "config-key",
  "edge-function",
] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

export const MATCHER_KINDS = [
  "subject-kind",
  "in-schema",
  "calls-routine",
  "references-relation",
  "references-type",
  "names-role",
  "reads-setting",
  "role-setting",
  "extension",
  "publication-member",
  "privilege",
  "exposed-schema",
  "sdk-factory",
  "sdk-call",
  "sdk-argument",
  "imports-package",
  "environment-name",
  "url-literal",
  "request-header",
  "literal-prefix",
  "project-path",
  "declares-type",
  "config-key",
] as const;
export type MatcherKind = (typeof MATCHER_KINDS)[number];

/** The forms of a report. */
export const OUTPUT_FORMATS = ["terminal", "json", "markdown", "html", "sarif"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

/** The forms of a listing: `rules` and `reads`. */
export const LISTING_FORMATS = ["terminal", "json"] as const;
export type ListingFormat = (typeof LISTING_FORMATS)[number];

/** The forms of `nightwell plan`: a checklist, and no HTML page. */
export const PLAN_FORMATS = [...LISTING_FORMATS, "markdown"] as const;
export type PlanFormat = (typeof PLAN_FORMATS)[number];

/** The forms of `nightwell check`. */
export const CHECK_FORMATS = [...LISTING_FORMATS, "sarif", "annotations"] as const;
export type CheckFormat = (typeof CHECK_FORMATS)[number];

/** What suppressed a finding the gate baseline records. */
export const SUPPRESSION_SOURCES = ["config", "inline"] as const;
export type SuppressionSource = (typeof SUPPRESSION_SOURCES)[number];

/** `updated`: the run wrote the baseline and judged nothing. */
export const CHECK_RESULTS = ["pass", "fail", "updated"] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];

/** The classes of a comparison with the gate baseline that can fail it. */
export const FAILING_CLASSES = [
  "new",
  "raised",
  "pack-changed",
  "gate-changed",
  "newly-skipped",
] as const;
export type FailingClass = (typeof FAILING_CLASSES)[number];

/** How the scanned head differs from the trusted ref in what decides the gate. */
export const GATE_CHANGES = [
  "config-added",
  "config-removed",
  "config-moved",
  "config-unreadable",
  "exposed-schemas-changed",
  "threshold-changed",
  "ignore-changed",
  "rule-off-added",
  "rule-off-removed",
  "suppression-added",
  "suppression-removed",
  "baseline-removed",
  "baseline-unreadable",
  "baseline-changed",
  "inline-suppression-added",
  "rules-changed",
  "coverage-gap-added",
] as const;
export type GateChangeKind = (typeof GATE_CHANGES)[number];

/** Why a file git tracks, which the code scan takes, was not read. */
export const SKIP_REASONS = [
  "default-ignore",
  "gitignore",
  "too-large",
  "link",
  "parse-failed",
  "not-read",
  "submodule",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/** Why a finding or a baseline entry was not compared; in the order they are looked for. */
export const NOT_COMPARED_REASONS = [
  "input-not-scanned",
  "input-incomplete",
  "input-not-in-baseline",
  "rule-off",
  "stale",
] as const;
export type NotComparedReason = (typeof NOT_COMPARED_REASONS)[number];

export const ERROR_KINDS = ["usage", "configuration", "connection", "runtime"] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

/** What a scan negotiated: `none` is a loopback or Unix-socket connection without TLS. */
export const TLS_STATES = ["verified", "unverified", "none"] as const;
export type TlsState = (typeof TLS_STATES)[number];

export const CONNECTION_FAILURES = [
  "refused",
  "unresolved",
  "unreachable",
  "timed-out",
  "unauthorised",
  "database-missing",
  "certificate-chain",
  "no-tls",
  "other",
] as const;
export type ConnectionFailure = (typeof CONNECTION_FAILURES)[number];

/**
 * What an audit says of a shim it finds installed. A newer shipped version reads `outdated` whatever
 * depends on the shim; `removable` needs complete coverage and no dependent.
 */
export const INSTALLED_SHIM_STATES = ["in-use", "removable", "outdated"] as const;
export type InstalledShimState = (typeof INSTALLED_SHIM_STATES)[number];

/** What kind of database a scan found: Supabase's hosted platform, a self-hosted or local one, or neither. */
export const DEPLOYMENTS = ["hosted", "self-hosted-or-local", "not-supabase", "unknown"] as const;
export type Deployment = (typeof DEPLOYMENTS)[number];

/** How a scanned database compares with the platform inventory the engine used. */
export const INVENTORY_STATES = ["matched", "differs", "none"] as const;
export type InventoryState = (typeof INVENTORY_STATES)[number];

/** What a report's deployment and inventory state rest on. */
export const DEPLOYMENT_BASES = [
  "signature-schemas",
  "signature-roles",
  "platform-host",
  "auth-migration-unread",
  "storage-migration-unread",
] as const;
export type DeploymentBasis = (typeof DEPLOYMENT_BASES)[number];

/**
 * Which wording a rule with a self-hosted override carries in a report: the override's when the
 * deployment is self-hosted or local; the hosted wording otherwise, with the unknown deployment
 * named as the reason.
 */
export const RULE_WORDINGS = ["hosted", "self-hosted", "hosted-deployment-unknown"] as const;
export type RuleWording = (typeof RULE_WORDINGS)[number];

/** What told the code scan to skip an entry of a scanned project. */
export const IGNORE_SOURCES = ["default", "gitignore", "config"] as const;
export type IgnoreSource = (typeof IGNORE_SOURCES)[number];

/** How large an area's dependency is by the score definition, in ascending order. */
export const BANDS = ["none", "low", "medium", "high"] as const;
export type Band = (typeof BANDS)[number];

export const AREA_SCORE_STATUSES = ["scanned", "incomplete", "not-scanned"] as const;
export type AreaScoreStatus = (typeof AREA_SCORE_STATUSES)[number];
