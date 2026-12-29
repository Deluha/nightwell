import type {
  Deployment,
  DeploymentBasis,
  ExposedSchemaSource,
  IgnoreSource,
  Input,
  InputStatus,
  InstalledShimState,
  InventoryState,
  RuleStatus,
  RuleWording,
  TlsState,
} from "./enumerations.ts";
import type { Finding, Subject } from "./finding.ts";
import type { Plan } from "./plan.ts";
import type { Score } from "./score.ts";
import type { CoverageEntry, RolePosture } from "./snapshot.ts";

export interface RuleSummary {
  id: string;
  title: string;
  status: RuleStatus;
  since: string;
  rationale: string;
  resolution: string;
  component: { name: string; licence: string };
  /** `built-in`, or the name of the external pack the rule came from. */
  pack: string;
  /** Present only for a rule with a self-hosted override: which wording this report carries. */
  wording?: RuleWording;
}

/** The environment variable a database is read from when no source is named. */
export const DATABASE_VARIABLE = "NIGHTWELL_DATABASE_URL";

/** What no scan reads; every report lists it (R11). */
export const NOT_ASSESSED: readonly string[] = [
  "Authentication providers and their settings",
  "Storage and bucket settings",
  "Edge-function secrets",
  "Gateway and network configuration",
  "The project's dashboard settings",
  "Code in languages other than JavaScript and TypeScript",
  "The hosted platform's own operations",
];

/**
 * What kind of database the scan found, what that rests on, how the platform inventory compared,
 * and the pack's hosted reference: `none`, or the date of the hosted-project snapshot its rules
 * were checked against.
 */
export interface PlatformReport {
  deployment: Deployment;
  basis: DeploymentBasis[];
  inventory: InventoryState;
  hosted_reference: string;
}

/** The configuration file an audit applied; the report holds `null` when none applied. */
export interface ConfigReport {
  path: string;
  digest: string;
  rules_off: { id: string; reason: string }[];
}

/** A directory of the scanned project that holds a `package.json`. */
export interface CodeUnit {
  /** Relative to the scanned directory, POSIX separators; "." is the directory itself. */
  path: string;
  name: string | null;
  /** The platform's packages it declares; `locked` is the version its lockfile settles. */
  sdk_packages: { name: string; range: string | null; locked: string | null }[];
}

/** What the code scan read of the working directory. */
export interface CodeReport {
  units: CodeUnit[];
  /** Source files. */
  files: { parsed: number; skipped: number; failed: number };
  /** The entries each source told the scan to skip; a skipped directory is one. */
  ignored: { source: IgnoreSource; skipped: number }[];
  links_skipped: number;
}

export interface AuditReport {
  schema_version: 1;
  tool: { name: "nightwell"; version: string };
  pack: {
    version: string;
    format_version: number;
    /** `sha256:` and the hex digest of the built-in pack's files. */
    digest: string;
    /** The external packs that were loaded, empty when there are none. */
    external: { name: string; version: string; digest: string }[];
  };
  label: string | null;
  config: ConfigReport | null;
  /** Volatile: never compared. */
  created_at: string;
  /** How the scan's database connection was secured, copied from the snapshot; null when no database was given. */
  tls: TlsState | null;
  /** The posture of the role the scan connected as, copied from the snapshot; null when no database was given. */
  connecting_role: RolePosture | null;
  /** Null when no database was given. */
  platform: PlatformReport | null;
  inputs: Record<Input, InputStatus>;
  /** Null when no source file, manifest or lockfile was found, and nothing was missed. */
  code: CodeReport | null;
  /** Null when no database was given. */
  exposed_schemas: { values: string[]; source: ExposedSchemaSource } | null;
  coverage: CoverageEntry[];
  /** The rules that fired, sorted by id. */
  rules: RuleSummary[];
  /** Sorted by area, rule id, then id. */
  findings: Finding[];
  /** Absent from a report written before the score existed. */
  score?: Score;
  /** Absent from a report written before the plan existed. */
  plan?: Plan;
  not_assessed: string[];
  /** The shims the database carries; absent when none was recognised. */
  installed_shims?: InstalledShim[];
}

export interface InstalledShim {
  id: string;
  /** The shim this one stands in for; absent unless it is a variant. */
  variant_of?: string;
  /** The oldest version a marker of the shim states. */
  version: number;
  shipped_version: number;
  state: InstalledShimState;
  /** The user's objects that depend on the shim, sorted. */
  dependents: Subject[];
}

/**
 * The findings by how a report counts them: those an unexpired suppression takes out, then, of the
 * rest, those of experimental rules and those of the other rules.
 */
export function splitFindings(
  findings: readonly Finding[],
  rules: readonly Pick<RuleSummary, "id" | "status">[],
): { stable: Finding[]; experimental: Finding[]; suppressed: Finding[] } {
  const apart = new Set(
    rules.filter((rule) => rule.status === "experimental").map((rule) => rule.id),
  );
  const shown = findings.filter((finding) => finding.suppression?.expired !== false);
  return {
    stable: shown.filter((finding) => !apart.has(finding.rule_id)),
    experimental: shown.filter((finding) => apart.has(finding.rule_id)),
    suppressed: findings.filter((finding) => finding.suppression?.expired === false),
  };
}

/** What a renderer may be told besides the report; every field has a default. */
export interface RenderOptions {
  /** Terminal form only: decorate with ANSI colour. Default false. */
  color?: boolean;
  /** Terminal form only: the line width in characters. Default 100; less than 80 is read as 80. */
  width?: number;
  /**
   * Terminal and Markdown forms: list every subject, not only the first of each rule; the terminal
   * also states each one's confidence and path. Default false.
   */
  verbose?: boolean;
}
