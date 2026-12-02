// Maps the location objects of fixture/manifest.yaml to the subjects of findings (the conventions in
// references/domain/findings.md), so the rule checker and the live tests hold a manifest entry to the
// findings on it the same way. A kind that no finding subject stands for (an index, a schema, a
// comment and the like) matches nothing.
import type { Subject } from "../../src/model/finding.ts";

export type LocationObject = Record<string, unknown>;

// The finding subject kind of each manifest object kind that has one.
const SUBJECT_KIND: Record<string, Subject["kind"]> = {
  table: "table",
  view: "view",
  "materialized-view": "materialized-view",
  "foreign-table": "foreign-table",
  column: "column",
  "column-default": "column-default",
  constraint: "constraint",
  policy: "policy",
  trigger: "trigger",
  function: "function",
  grant: "grant",
  "default-privilege": "default-privilege",
  extension: "extension",
  "publication-table": "publication-table",
  "role-setting": "role-setting",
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
  if (SUBJECT_KIND[kind] !== subject.kind) return false;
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
      return (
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
    default:
      return false;
  }
}
