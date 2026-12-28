// Which shims a scanned database already carries, and what of the user's still depends on each. An
// object is a shim's only when its marker names a shipped shim that lists that very object, so a
// marker alone cannot take an object out of a report. Every name comes from the shim index.
import { referencedNames } from "../engine/facts.ts";
import { coverageIncomplete } from "../engine/platform.ts";
import { compareText } from "../model/canonical.ts";
import {
  defaultPrivilegeSubject,
  grantSubject,
  RELATION_SUBJECT_KINDS,
  subjectKey,
  type Subject,
} from "../model/finding.ts";
import type { InstalledShim } from "../model/report.ts";
import { SHIM_MARKER_PATTERN, type Shim } from "../model/shim.ts";
import type { CatalogSnapshot } from "../model/snapshot.ts";
import type { ShimSet } from "./load.ts";
import { printedType } from "./sql.ts";

/** The names of the recognised objects, as the snapshot's lists write them. */
export interface ShimObjects {
  schemas: ReadonlySet<string>;
  roles: ReadonlySet<string>;
  /** `schema.name`. */
  tables: ReadonlySet<string>;
  /** `schema.name(arguments)`, with the arguments both as the index and as the routine list write them. */
  functions: ReadonlySet<string>;
}

export interface Recognition {
  objects: ShimObjects;
  /** In the index's order. */
  installed: InstalledShim[];
}

const MARKER = new RegExp(SHIM_MARKER_PATTERN);

/** The queries whose rows name the recognised objects and what depends on them. */
const NEEDED = [
  "comments",
  "schemas",
  "roles",
  "relations",
  "routines",
  "extensions",
  "dependencies",
  "policies",
  "schema-grants",
  "table-grants",
  "column-grants",
  "function-grants",
  "default-privileges",
  "user-mappings",
] as const;

/** The arguments of a signature, each a printed type name, or `name type` in the routine list. */
const argumentList = (text: string): string[] => (text === "" ? [] : text.split(/, ?/));

/**
 * The routine list writes arguments as `name type` and a comment's identity writes the types alone,
 * both in printed type names; the index writes the types in `pg_catalog`.
 */
function sameArguments(listed: string, indexed: string): boolean {
  const given = argumentList(listed);
  const wanted = argumentList(indexed).map(printedType);
  return (
    given.length === wanted.length &&
    wanted.every((type, at) => given[at] === type || given[at]?.endsWith(` ${type}`) === true)
  );
}

/** Whether a comment is on the object an index entry names. */
function isListed(object: Shim["objects"][number], on: Subject): boolean {
  if (object.kind === "role" || object.kind !== on.kind) return false;
  if (on.kind === "schema") return object.name === on.name;
  if (on.kind !== "function") return object.name === `${on.schema}.${on.name}`;
  const [name, rest = ""] = object.name.split("(");
  const printed = (text: string): string => argumentList(text).map(printedType).join(", ");
  return (
    name === `${on.schema}.${on.name}` && printed(on.signature ?? "") === printed(rest.slice(0, -1))
  );
}

interface Marked {
  shim: Shim;
  version: number;
  on: Subject;
}

/** The comments that mark an object its shim lists. */
function markedObjects({ shims }: ShimSet, snapshot: CatalogSnapshot): Marked[] {
  return snapshot.comments.flatMap(({ on, shim: marker }) => {
    if (typeof marker !== "string" || !MARKER.test(marker)) return [];
    const [, id, version] = marker.split(":");
    const shim = shims.find((one) => one.id === id);
    const listed = shim?.objects.some((object) => isListed(object, on));
    return shim !== undefined && listed === true ? [{ shim, version: Number(version), on }] : [];
  });
}

interface Own {
  shim: Shim;
  version: number;
  objects: ShimObjects & Record<keyof ShimObjects, Set<string>>;
}

/** The recognised objects of each installed shim. */
function byShim(set: ShimSet, snapshot: CatalogSnapshot): Own[] {
  const marked = markedObjects(set, snapshot);
  const roles = new Set(snapshot.roles.map(({ name }) => name));
  return set.shims.flatMap((shim) => {
    const mine = marked.filter((one) => one.shim === shim);
    if (mine.length === 0) return [];
    const objects = {
      schemas: new Set<string>(),
      roles: new Set<string>(),
      tables: new Set<string>(),
      functions: new Set<string>(),
    };
    for (const { on } of mine) {
      if (on.kind === "schema") objects.schemas.add(on.name);
      else if (on.kind === "table") objects.tables.add(`${on.schema}.${on.name}`);
      else if (on.kind === "function") {
        objects.functions.add(`${on.schema}.${on.name}(${on.signature ?? ""})`);
        for (const routine of snapshot.routines) {
          if (
            routine.schema === on.schema &&
            routine.name === on.name &&
            sameArguments(routine.signature, on.signature ?? "")
          ) {
            objects.functions.add(`${on.schema}.${on.name}(${routine.signature})`);
          }
        }
      }
    }
    // A role has no comment this tool reads: it stands with the marked schema its shim lists.
    if (objects.schemas.size > 0) {
      for (const { kind, name } of shim.objects) {
        if (kind === "role" && roles.has(name)) objects.roles.add(name);
      }
    }
    return [{ shim, version: Math.min(...mine.map(({ version }) => version)), objects }];
  });
}

const RELATION_PARTS: ReadonlySet<string> = new Set(["column", "column-default", "constraint"]);

/** Whether a subject is a recognised object or a part of a recognised table. */
export function isShimObject(objects: ShimObjects, subject: Subject): boolean {
  const { kind, schema, name, signature, parent } = subject;
  if (kind === "schema") return objects.schemas.has(name);
  if (kind === "function") return objects.functions.has(`${schema}.${name}(${signature ?? ""})`);
  if (RELATION_PARTS.has(kind)) return objects.tables.has(parent ?? "");
  return kind === "table" && objects.tables.has(`${schema}.${name}`);
}

/** Whether a grant is on a recognised object. */
export function isShimGrant(
  objects: ShimObjects,
  grant: CatalogSnapshot["grants"][number],
): boolean {
  switch (grant.on) {
    case "schema":
      return objects.schemas.has(grant.name);
    case "function":
      return objects.functions.has(`${grant.schema}.${grant.name}(${grant.signature ?? ""})`);
    case "table":
      return objects.tables.has(`${grant.schema}.${grant.name}`);
    case "column":
      // A column grant's name is the table and the column.
      return [...objects.tables].some((table) =>
        `${grant.schema}.${grant.name}`.startsWith(`${table}.`),
      );
    default:
      return false;
  }
}

/** The union of what every installed shim owns. */
function union(owns: readonly Own[]): ShimObjects {
  const of = (key: keyof ShimObjects): Set<string> =>
    new Set(owns.flatMap(({ objects }) => [...objects[key]]));
  return {
    schemas: of("schemas"),
    roles: of("roles"),
    tables: of("tables"),
    functions: of("functions"),
  };
}

const routineSubject = (routine: CatalogSnapshot["routines"][number]): Subject => ({
  kind: "function",
  schema: routine.schema,
  name: routine.name,
  signature: routine.signature,
  parent: null,
});

const named = (
  kind: Subject["kind"],
  schema: string | null,
  name: string,
  parent: string | null = null,
): Subject => ({ kind, schema, name, signature: null, parent });

/** A relation as a subject; none for a sequence, which belongs to a column. */
const relationSubjects = ({
  kind,
  schema,
  name,
}: CatalogSnapshot["relations"][number]): Subject[] =>
  kind === "sequence" ? [] : [named(RELATION_SUBJECT_KINDS[kind], schema, name)];

/** What of the user's depends on the objects one shim owns; `all` is what every shim owns. */
function dependentsOf(own: ShimObjects, all: ShimObjects, snapshot: CatalogSnapshot): Subject[] {
  const found = new Map<string, Subject>();
  const add = (subject: Subject): void => {
    if (!isShimObject(all, subject)) found.set(subjectKey(subject), subject);
  };
  const { schemas, roles, tables, functions } = own;
  // The names a routine's body or a dependency can give an owned object.
  const names = new Set([...tables, ...[...functions].map((one) => one.split("(")[0] ?? "")]);

  // Text bodies record no dependency: what they name is read from their tokens.
  const routines = snapshot.routines.filter(
    (routine) => routine.extension === null && !isShimObject(all, routineSubject(routine)),
  );
  for (const routine of routines) {
    const references = referencedNames(routine.body?.tokens ?? [], routine.search_path);
    if (references.some((name) => names.has(name))) add(routineSubject(routine));
  }
  const inBodies = new Set([...found.values()].map(({ schema, name }) => `${schema}.${name}`));

  for (const { from, to } of snapshot.dependencies) {
    const relation = to.kind === "column" ? (to.parent ?? "") : `${to.schema}.${to.name}`;
    const onOwned =
      (to.kind === "function" && functions.has(`${to.schema}.${to.name}(${to.signature ?? ""})`)) ||
      tables.has(relation) ||
      schemas.has((to.kind === "schema" ? to.name : to.schema) ?? "");
    if (!onOwned) continue;
    if (from.kind !== "function") {
      add(from);
      continue;
    }
    // The two sources write a function's arguments differently: take the routine list's subject.
    const listed = routines.filter(
      ({ schema, name }) => schema === from.schema && name === from.name,
    );
    const [only, ...more] = listed;
    if (only !== undefined && more.length === 0) add(routineSubject(only));
    else if (!inBodies.has(`${from.schema}.${from.name}`)) add(from);
  }

  // What stands in an owned schema depends on it.
  for (const relation of snapshot.relations) {
    if (relation.extension !== null || !schemas.has(relation.schema)) continue;
    relationSubjects(relation).forEach(add);
  }
  for (const routine of routines) if (schemas.has(routine.schema)) add(routineSubject(routine));
  for (const extension of snapshot.extensions) {
    if (schemas.has(extension.schema)) add(named("extension", extension.schema, extension.name));
  }

  // A role is not a dependency the dependencies query reads: what names or grants to it is listed.
  for (const policy of snapshot.policies) {
    if (policy.roles.some((role) => roles.has(role))) {
      add(named("policy", policy.schema, policy.name, `${policy.schema}.${policy.table}`));
    }
  }
  for (const grant of snapshot.grants) {
    if (roles.has(grant.grantee) && !isShimGrant(all, grant)) add(grantSubject(grant));
  }
  for (const entry of snapshot.default_privileges) {
    if (roles.has(entry.grantee) || roles.has(entry.role)) add(defaultPrivilegeSubject(entry));
  }
  for (const mapping of snapshot.user_mappings) {
    if (roles.has(mapping.role)) add(named("user-mapping", null, mapping.server, mapping.role));
  }
  for (const schema of snapshot.schemas) {
    if (schema.extension === null && roles.has(schema.owner)) {
      add(named("schema", null, schema.name));
    }
  }
  for (const relation of snapshot.relations) {
    if (relation.extension === null && roles.has(relation.owner)) {
      relationSubjects(relation).forEach(add);
    }
  }
  for (const routine of routines) if (roles.has(routine.owner)) add(routineSubject(routine));

  return [...found].sort(([a], [b]) => compareText(a, b)).map(([, subject]) => subject);
}

export function recogniseShims(set: ShimSet, snapshot: CatalogSnapshot): Recognition {
  const owns = byShim(set, snapshot);
  const objects = union(owns);
  const incomplete = NEEDED.some((query) => coverageIncomplete(snapshot, query));
  const installed = owns.map(({ shim, version, objects: own }): InstalledShim => {
    const dependents = dependentsOf(own, objects, snapshot);
    const state =
      shim.version > version
        ? "outdated"
        : dependents.length > 0 || incomplete
          ? "in-use"
          : "removable";
    return { id: shim.id, version, shipped_version: shim.version, state, dependents };
  });
  return { objects, installed };
}
