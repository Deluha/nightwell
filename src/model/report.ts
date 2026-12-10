import type {
  Deployment,
  DeploymentBasis,
  ExposedSchemaSource,
  InventoryState,
  Input,
  InputStatus,
  RuleStatus,
  TlsState,
} from "./enumerations.ts";
import type { Finding } from "./finding.ts";
import type { CoverageEntry, RolePosture } from "./snapshot.ts";

export interface RuleSummary {
  id: string;
  title: string;
  status: RuleStatus;
  since: string;
  rationale: string;
  resolution: string;
  component: { name: string; licence: string };
}

/** What no scan of the database can see; every report lists it (R11). */
export const NOT_ASSESSED: readonly string[] = [
  "Authentication providers and their settings",
  "Storage and bucket settings",
  "Edge-function secrets",
  "Gateway and network configuration",
  "The project's dashboard settings",
  "Application code, until the code scan exists",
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

export interface AuditReport {
  schema_version: 1;
  tool: { name: "nightwell"; version: string };
  pack: { version: string; format_version: number };
  label: string | null;
  /** Volatile: never compared. */
  created_at: string;
  /** How the scan's database connection was secured, copied from the snapshot. */
  tls: TlsState;
  /** The posture of the role the scan connected as, copied from the snapshot. */
  connecting_role: RolePosture;
  platform: PlatformReport;
  inputs: Record<Input, InputStatus>;
  exposed_schemas: { values: string[]; source: ExposedSchemaSource };
  coverage: CoverageEntry[];
  /** The rules that fired, sorted by id. */
  rules: RuleSummary[];
  /** Sorted by area, rule id, then id. */
  findings: Finding[];
  not_assessed: string[];
}

/** What a renderer may be told besides the report; every field has a default. */
export interface RenderOptions {
  /** Terminal form only: decorate with ANSI colour. Default false. */
  color?: boolean;
  /** Terminal form only: the line width in characters. Default 100; less than 80 is read as 80. */
  width?: number;
  /** Terminal form only: list every subject with its confidence and path. Default false. */
  verbose?: boolean;
}
