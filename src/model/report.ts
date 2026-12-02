import type { ExposedSchemaSource, Input, InputStatus, RuleStatus } from "./enumerations.ts";
import type { Finding } from "./finding.ts";
import type { CoverageEntry } from "./snapshot.ts";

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

export interface AuditReport {
  schema_version: 1;
  tool: { name: "nightwell"; version: string };
  pack: { version: string; format_version: number };
  label: string | null;
  /** Volatile: never compared. */
  created_at: string;
  inputs: Record<Input, InputStatus>;
  exposed_schemas: { values: string[]; source: ExposedSchemaSource };
  coverage: CoverageEntry[];
  /** The rules that fired, sorted by id. */
  rules: RuleSummary[];
  /** Sorted by area, rule id, then id. */
  findings: Finding[];
  not_assessed: string[];
}
