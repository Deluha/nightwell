import { createHash } from "node:crypto";
import type { FeatureArea } from "./areas.ts";
import type {
  Category,
  Confidence,
  FactSource,
  Severity,
  SubjectKind,
  Target,
  TieKind,
} from "./enumerations.ts";

// The conventions per subject kind are in references/domain/findings.md.
export interface Subject {
  kind: SubjectKind;
  schema: string | null;
  name: string;
  signature: string | null;
  parent: string | null;
}

export interface SourceRef {
  url: string;
  /** The date the source was read, YYYY-MM-DD. */
  read: string;
}

export interface Evidence {
  fact_source: FactSource;
  matched: string;
  /** Qualified names along the chain; transitive evidence only, otherwise empty. */
  path: string[];
}

/** A suppression that matched the finding; the finding is kept, never removed. */
export interface FindingSuppression {
  reason: string;
  expires: string | null;
  /** True when `expires` is before the analysis day; the finding then counts as unsuppressed. */
  expired: boolean;
  /** Present for an inline directive; without it the configuration file suppressed the finding. */
  by?: "inline";
}

export interface DatabaseLocation {
  input: "database";
}
export interface CodeLocation {
  input: "code";
  /** Relative to the scanned directory, POSIX separators. */
  file: string;
  line: number;
  /** From 1. */
  column: number;
  /** The enclosing symbol; null at module level. */
  symbol: string | null;
}
export interface ProjectConfigLocation {
  input: "project-config";
  /** Relative to the scanned directory, POSIX separators. */
  file: string;
  /** The dotted key, a segment that may not be shown as `?`. */
  key: string;
}
export type Location = DatabaseLocation | CodeLocation | ProjectConfigLocation;

export interface Finding {
  id: string;
  rule_id: string;
  area: FeatureArea;
  category: Category;
  severity: Severity;
  confidence: Confidence;
  tie_kind: TieKind | null;
  target: Target;
  subject: Subject;
  location: Location;
  evidence: Evidence;
  message: string;
  sources: SourceRef[];
  suppression?: FindingSuppression;
  /** The database object the call of a code finding names, where the snapshot holds it. */
  reaches?: Subject;
  /** The id of the compatibility shim that answers a database finding. */
  shim?: string;
}

/** `schema.name`, or the name when the schema is null. */
export function qualifiedName(subject: Pick<Subject, "schema" | "name">): string {
  return subject.schema === null ? subject.name : `${subject.schema}.${subject.name}`;
}

/** The kinds whose `parent` is the table's qualified name (references/domain/findings.md). */
export const TABLE_SCOPED_KINDS: readonly SubjectKind[] = [
  "column",
  "column-default",
  "constraint",
  "policy",
  "rls",
  "replica-identity",
  "trigger",
];

/**
 * A grant's parent is `<on>:<grantee>:<privilege>`: `on` and the privilege hold no colon, the grantee
 * may. Default privileges' parent is `<grantor>:<grantee>:<privilege>`: the privilege holds none and
 * the grantee is taken to hold none, so the grantor, which may, is the rest.
 */
export function splitParent(
  parent: string,
  kind: "grant" | "default-privilege",
): [string, string, string] | null {
  const last = parent.lastIndexOf(":");
  const edge = kind === "grant" ? parent.indexOf(":") : parent.lastIndexOf(":", last - 1);
  return edge > 0 && last > edge
    ? [parent.slice(0, edge), parent.slice(edge + 1, last), parent.slice(last + 1)]
    : null;
}

/** The kinds of what is found in a project's files. */
export type CodeSubjectKind = Extract<
  Subject["kind"],
  | "code-call"
  | "code-import"
  | "code-literal"
  | "environment-name"
  | "source-file"
  | "edge-function"
>;
const CODE_SUBJECT_KINDS: readonly Subject["kind"][] = [
  "code-call",
  "code-import",
  "code-literal",
  "environment-name",
  "source-file",
  "edge-function",
] satisfies CodeSubjectKind[];

/**
 * The name a person reads: a table-scoped subject as `<table>.<name>` (the table's qualified name
 * is its parent), a grant as `<on> <object> to <grantee> (<privilege>)`, default privileges as
 * their grantor, scope, object type, grantee and privilege, an extension as its name, a role setting as
 * `role (setting)`, a user mapping as `server (role)`, a routine with its identity arguments, and anything else as its qualified
 * name. Unencoded: each renderer encodes.
 */
export function subjectDisplay(subject: Subject): string {
  const { kind, parent, signature } = subject;
  if (TABLE_SCOPED_KINDS.includes(kind) && parent !== null) return `${parent}.${subject.name}`;
  if (kind === "extension") return subject.name;
  const inFile = kind === "config-key" || CODE_SUBJECT_KINDS.includes(kind);
  if (inFile && parent !== null) return `${subject.name} in ${parent}`;
  if (kind === "role-setting")
    return parent === null ? subject.name : `${subject.name} (${parent})`;
  if (kind === "user-mapping" && parent !== null) return `${subject.name} (${parent})`;
  const name = qualifiedName(subject);
  const parts =
    parent === null || (kind !== "grant" && kind !== "default-privilege")
      ? null
      : splitParent(parent, kind);
  if (kind === "default-privilege" && parts !== null) {
    const [grantor, grantee, privilege] = parts;
    return `default privileges of ${grantor} in ${subject.schema ?? "all schemas"} on ${subject.name} to ${grantee} (${privilege})`;
  }
  const object =
    signature !== null && (kind === "function" || kind === "grant")
      ? `${name}(${signature})`
      : name;
  if (kind === "grant" && parts !== null) {
    const [on, grantee, privilege] = parts;
    return `${on} ${object} to ${grantee} (${privilege})`;
  }
  return object;
}

/** The subject kind of a snapshot relation kind; a sequence is no subject. */
export const RELATION_SUBJECT_KINDS = {
  table: "table",
  "partitioned-table": "table",
  view: "view",
  "materialized-view": "materialized-view",
  "foreign-table": "foreign-table",
} as const;

/** The subject of one grant row; the engine and the platform inventory name a grant the same way. */
export function grantSubject(grant: {
  on: string;
  schema: string | null;
  name: string;
  signature: string | null;
  grantee: string;
  privilege: string;
}): Subject {
  return {
    kind: "grant",
    schema: grant.schema,
    name: grant.name,
    signature: grant.signature,
    parent: `${grant.on}:${grant.grantee}:${grant.privilege}`,
  };
}

/**
 * The relation name of a column grant's joined `relation.column` name. The joined name is ambiguous,
 * so a relation whose own name contains a dot is cut at the first dot.
 */
export function columnGrantRelation(name: string): string {
  return name.split(".")[0] ?? "";
}

/** One string per database-level grant (grantee and privilege), for maps and sets. */
export function databaseGrantKey(grant: { grantee: string; privilege: string }): string {
  return JSON.stringify([grant.grantee, grant.privilege]);
}

/** The subject of one default-privilege row, named the way `grantSubject` names a grant. */
export function defaultPrivilegeSubject(entry: {
  role: string;
  schema: string | null;
  object_type: string;
  grantee: string;
  privilege: string;
}): Subject {
  return {
    kind: "default-privilege",
    schema: entry.schema,
    name: entry.object_type,
    signature: null,
    parent: `${entry.role}:${entry.grantee}:${entry.privilege}`,
  };
}

/** One string per subject identity, for maps and sets. */
export function subjectKey(subject: Subject): string {
  return JSON.stringify([
    subject.kind,
    subject.schema,
    subject.name,
    subject.signature,
    subject.parent,
  ]);
}

const ID_DOMAIN = "nightwell-finding-v2";

// A JSON array keeps the parts apart whatever text they hold.
const idOf = (parts: readonly (string | number | null)[]): string =>
  createHash("sha256")
    .update(JSON.stringify([ID_DOMAIN, ...parts]), "utf8")
    .digest("hex")
    .slice(0, 16);

// Only what identifies the finding goes in, so the id survives a re-scan, a new pack version and
// reworded messages.
export function findingId(ruleId: string, subject: Subject): string {
  const { kind, schema, name, signature, parent } = subject;
  return idOf([ruleId, kind, schema, name, signature, parent]);
}

/** No line or column: `ordinal` is the position, from 1 in source order, among equal other parts. */
export function codeFindingId(
  ruleId: string,
  call: { file: string; symbol: string | null; call: string },
  ordinal: number,
  kind: CodeSubjectKind = "code-call",
): string {
  return idOf([ruleId, kind, call.file, call.symbol, call.call, ordinal]);
}

/** One finding for each shown key of a file, so no ordinal. */
export function configFindingId(ruleId: string, file: string, key: string): string {
  return idOf([ruleId, "config-key", file, key]);
}
