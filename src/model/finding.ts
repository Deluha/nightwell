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

export interface DatabaseLocation {
  input: "database";
}
export type Location = DatabaseLocation;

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
}

/** `schema.name`, or the name when the schema is null. */
export function qualifiedName(subject: Pick<Subject, "schema" | "name">): string {
  return subject.schema === null ? subject.name : `${subject.schema}.${subject.name}`;
}

/** The kinds whose `parent` is the table's qualified name (references/domain/findings.md). */
const TABLE_SCOPED_KINDS: readonly SubjectKind[] = [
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
function splitParent(
  parent: string,
  kind: "grant" | "default-privilege",
): [string, string, string] | null {
  const last = parent.lastIndexOf(":");
  const edge = kind === "grant" ? parent.indexOf(":") : parent.lastIndexOf(":", last - 1);
  return edge > 0 && last > edge
    ? [parent.slice(0, edge), parent.slice(edge + 1, last), parent.slice(last + 1)]
    : null;
}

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

const ID_DOMAIN = "nightwell-finding-v1";

// Only what identifies the finding goes in, so the id survives a re-scan, a new pack version and
// reworded messages.
export function findingId(ruleId: string, subject: Subject): string {
  const material = [
    ID_DOMAIN,
    ruleId,
    subject.kind,
    qualifiedName(subject),
    subject.signature ?? "",
    subject.parent ?? "",
  ].join("\0");
  return createHash("sha256").update(material, "utf8").digest("hex").slice(0, 16);
}
