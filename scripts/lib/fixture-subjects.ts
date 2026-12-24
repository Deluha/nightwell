// Maps the location objects of fixture/manifest.yaml to the subjects of findings (the conventions in
// references/domain/findings.md), so the rule checker and the live tests hold a manifest entry to the
// findings on it the same way. A kind that no finding subject stands for (an index, a schema, a
// comment and the like) matches nothing.
import type { SubjectKind } from "../../src/model/enumerations.ts";
import type { Subject } from "../../src/model/finding.ts";

export type LocationObject = Record<string, unknown>;

// The manifest object kind that a finding subject of each kind stands for; null where no finding has
// a subject of that kind. Every kind is listed, so a new one has to be placed here.
export const MANIFEST_OBJECT: Record<SubjectKind, string | null> = {
  schema: null,
  table: "table",
  column: "column",
  "column-default": "column-default",
  constraint: "constraint",
  index: null,
  policy: "policy",
  rls: null,
  function: "function",
  trigger: "trigger",
  view: "view",
  "materialized-view": "materialized-view",
  grant: "grant",
  "default-privilege": "default-privilege",
  extension: "extension",
  publication: null,
  "publication-table": "publication-table",
  "replica-identity": null,
  "role-setting": "role-setting",
  "cron-job": "cron-job",
  "vault-secret": "vault-secret",
  queue: "queue",
  "foreign-server": "foreign-server",
  "user-mapping": "user-mapping",
  "foreign-table": "foreign-table",
  bucket: "bucket",
  comment: null,
  operator: null,
  role: null,
  "event-trigger": null,
  type: null,
  "security-label": "security-label",
  "code-call": null,
  "code-import": null,
  "code-literal": null,
  "environment-name": null,
  "source-file": null,
  "config-key": null,
  "edge-function": null,
};

// The object type a default privilege's subject carries, by the plural the manifest writes.
const DEFAULT_PRIVILEGE_TYPE: Record<string, string> = { tables: "table", functions: "function" };

const text = (object: LocationObject, field: string): string => {
  const value = object[field];
  return typeof value === "string" ? value : "";
};

/** True when the finding subject stands for the manifest's location object. */
export function subjectMatchesObject(subject: Subject, object: LocationObject): boolean {
  const kind = text(object, "object");
  if (MANIFEST_OBJECT[subject.kind] !== kind) return false;
  const name = text(object, "name");
  const schema = text(object, "schema");
  const table = `${schema}.${text(object, "table")}`;
  switch (kind) {
    case "table":
    case "view":
    case "materialized-view":
    case "foreign-table":
      return subject.schema === schema && subject.name === name;
    case "column":
    case "column-default":
    case "constraint":
    case "policy":
    case "trigger":
      return subject.schema === schema && subject.name === name && subject.parent === table;
    case "function":
      return (
        subject.schema === schema &&
        subject.name === name &&
        subject.signature === text(object, "args")
      );
    case "grant": {
      const parent = `${text(object, "on")}:${text(object, "role")}:${text(object, "privilege").toUpperCase()}`;
      const signature = text(object, "args");
      // A schema grant has no schema of its own; its name is the schema.
      return (
        (text(object, "on") === "schema" || subject.schema === schema) &&
        subject.name === name &&
        subject.parent === parent &&
        (signature === "" || subject.signature === signature)
      );
    }
    case "default-privilege": {
      const tail = `:${text(object, "role")}:${text(object, "privilege").toUpperCase()}`;
      return (
        subject.schema === schema &&
        subject.name === (DEFAULT_PRIVILEGE_TYPE[name] ?? name) &&
        (subject.parent ?? "").endsWith(tail)
      );
    }
    case "extension":
      return subject.name === name;
    case "publication-table":
      return (
        subject.schema === schema &&
        subject.name === text(object, "table") &&
        subject.parent === name
      );
    case "role-setting":
      return subject.name === text(object, "role") && subject.parent === text(object, "setting");
    case "cron-job":
    case "vault-secret":
    case "queue":
    case "foreign-server":
    case "bucket":
      return subject.name === name;
    case "user-mapping":
      return subject.name === name && subject.parent === text(object, "role");
    case "security-label":
      return subject.schema === schema && subject.name === `${text(object, "table")}.${name}`;
    default:
      return false;
  }
}
