// Which shims a scanned database already carries, and what of the user's still depends on each. An
// object is a shim's only when its marker names a shipped shim that lists that very object, so a
// marker alone cannot take an object out of a report. Every name comes from the shim index.
import { referencedNames, typeName } from "../engine/facts.ts";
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
import { SHIM_KEY_PATTERN, SHIM_MARKER_PATTERN, type Shim } from "../model/shim.ts";
import type { CatalogSnapshot } from "../model/snapshot.ts";
import type { ShimSet } from "./load.ts";
import { dottedRelations, isShimGrant, isShimObject, type ShimObjects } from "./objects.ts";
import { sameSignature, signatureKey } from "./sql.ts";

export interface Recognition {
  objects: ShimObjects;
  /** In the index's order. */
  installed: InstalledShim[];
}

const MARKER = new RegExp(SHIM_MARKER_PATTERN);
const SHIM_KEY = new RegExp(SHIM_KEY_PATTERN);

/** The queries whose rows name the recognised objects and what depends on them. */
const NEEDED = [
  "comments",
  "schemas",
  "roles",
  "relations",
  "columns",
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
  "database-grants",
  "role-memberships",
  "constraints",
  "publications",
  "publication-tables",
  "publication-schemas",
  "event-triggers",
] as const;

/** Whether a comment is on the object an index entry names. */
function isListed(object: Shim["objects"][number], on: Subject): boolean {
  if (object.kind === "role" || object.kind !== on.kind) return false;
  if (on.kind === "schema") return object.name === on.name;
  if (on.kind !== "function") return object.name === `${on.schema}.${on.name}`;
  return sameSignature(`${on.schema}.${on.name}(${on.signature ?? ""})`, object.name);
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

/** Whether the snapshot holds the object an index entry names; no role, whose comment is not read. */
function stands({ kind, name }: Shim["objects"][number], snapshot: CatalogSnapshot): boolean {
  if (kind === "schema") return snapshot.schemas.some((schema) => schema.name === name);
  if (kind === "table") {
    return snapshot.relations.some((one) => `${one.schema}.${one.name}` === name);
  }
  return (
    kind === "function" &&
    snapshot.routines.some((one) =>
      sameSignature(`${one.schema}.${one.name}(${one.signature})`, name),
    )
  );
}

interface Own {
  shim: Shim;
  version: number;
  /** A listed object is there without this shim's marker, so its removal script refuses. */
  unmarked: boolean;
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
    const signed = new Set<string>();
    for (const { on } of mine) {
      if (on.kind === "schema") objects.schemas.add(on.name);
      else if (on.kind === "table") objects.tables.add(`${on.schema}.${on.name}`);
      else if (on.kind === "function") {
        const signature = `${on.schema}.${on.name}(${on.signature ?? ""})`;
        objects.functions.add(signature);
        signed.add(signatureKey(signature));
      }
    }
    // A comment names a function by its types; the routine list's way of writing it joins them.
    for (const { schema, name, signature } of snapshot.routines) {
      const written = `${schema}.${name}(${signature})`;
      if (signed.has(signatureKey(written))) objects.functions.add(written);
    }
    // A role has no comment this tool reads: it stands with the marked schema its shim lists.
    if (objects.schemas.size > 0) {
      for (const { kind, name } of shim.objects) {
        if (kind === "role" && roles.has(name)) objects.roles.add(name);
      }
    }
    // Another shim's marker does not count, a variant's included: the script asks for its own id.
    const unmarked = shim.objects.some(
      (object) => stands(object, snapshot) && !mine.some(({ on }) => isListed(object, on)),
    );
    const version = Math.min(...mine.map((one) => one.version));
    return [{ shim, version, unmarked, objects }];
  });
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

/**
 * What of the user's depends on the objects one shim owns; `all` is what every shim owns. `held` says
 * that something depends on them that no subject kind names.
 */
function dependentsOf(
  own: ShimObjects,
  all: ShimObjects,
  snapshot: CatalogSnapshot,
): { dependents: Subject[]; held: boolean } {
  const found = new Map<string, Subject>();
  // A column of the user's on another shim's table has no subject here, and still holds the type.
  let columnOnShim = false;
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

  const listedAt = new Map<string, typeof routines>();
  for (const routine of routines) {
    const name = `${routine.schema}.${routine.name}`;
    const group = listedAt.get(name);
    if (group === undefined) listedAt.set(name, [routine]);
    else group.push(routine);
  }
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
    const [only, ...more] = listedAt.get(`${from.schema}.${from.name}`) ?? [];
    if (only !== undefined && more.length === 0) add(routineSubject(only));
    else if (!inBodies.has(`${from.schema}.${from.name}`)) add(from);
  }

  // No dependency of a column on its type is read: the printed type says which it is.
  for (const relation of snapshot.relations) {
    if (relation.extension !== null) continue;
    for (const column of relation.columns) {
      const type = typeName(column.type);
      if (
        type !== null &&
        (schemas.has(type.schema) || tables.has(`${type.schema}.${type.name}`))
      ) {
        const table = `${relation.schema}.${relation.name}`;
        const subject = named("column", relation.schema, column.name, table);
        add(subject);
        // Of a shim's type, the column is its own object: on another shim's table nothing lists it.
        columnOnShim ||= !tables.has(table) && isShimObject(all, subject);
      }
    }
  }

  // A constraint on an owned table goes with it only where the removal script exempts it.
  for (const { schema, table, name, kind } of snapshot.constraints) {
    const exempt =
      kind === "primary-key" || kind === "not-null" || (kind === "unique" && SHIM_KEY.test(name));
    if (exempt || !tables.has(`${schema}.${table}`)) continue;
    const subject = named("constraint", schema, name, `${schema}.${table}`);
    found.set(subjectKey(subject), subject);
  }

  for (const publication of snapshot.publications) {
    if (
      roles.has(publication.owner) ||
      publication.schemas.some((schema) => schemas.has(schema)) ||
      publication.tables.some(({ schema, table }) => tables.has(`${schema}.${table}`))
    ) {
      add(named("publication", null, publication.name));
    }
  }
  for (const { name, routine } of snapshot.event_triggers) {
    if (functions.has(`${routine.schema}.${routine.name}(${routine.signature})`)) {
      add(named("event-trigger", null, name));
    }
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

  // Dropping a role ends its memberships, in both directions.
  for (const { name, member_of } of snapshot.roles) {
    for (const granted of member_of) {
      if (roles.has(name) && !all.roles.has(granted)) add(named("role", null, granted));
      if (roles.has(granted) && !all.roles.has(name)) add(named("role", null, name));
    }
  }

  // A role is not a dependency the dependencies query reads: what names or grants to it is listed.
  for (const policy of snapshot.policies) {
    if (policy.roles.some((role) => roles.has(role))) {
      add(named("policy", policy.schema, policy.name, `${policy.schema}.${policy.table}`));
    }
  }
  const dotted = dottedRelations(snapshot);
  for (const grant of snapshot.grants) {
    const names = roles.has(grant.grantee) || roles.has(grant.grantor);
    if (names && !isShimGrant(all, grant, dotted)) add(grantSubject(grant));
  }
  for (const entry of snapshot.default_privileges) {
    const names = roles.has(entry.grantee) || roles.has(entry.role);
    if (names || schemas.has(entry.schema ?? "")) add(defaultPrivilegeSubject(entry));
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

  // A sequence has no subject kind here, so it holds its shim without being listed.
  const held =
    columnOnShim ||
    snapshot.relations.some(
      ({ kind, schema, owner, extension }) =>
        kind === "sequence" && extension === null && (schemas.has(schema) || roles.has(owner)),
    );
  const dependents = [...found].sort(([a], [b]) => compareText(a, b)).map(([, subject]) => subject);
  return { dependents, held };
}

/** The ids a shim requires, directly or through other shims, installed or not. */
function requirements(shim: Shim, { shims }: ShimSet): ReadonlySet<string> {
  const ids = new Set(shim.requires);
  // A set's walk reaches what is added to it on the way.
  for (const id of ids) {
    for (const next of shims.find((one) => one.id === id)?.requires ?? []) ids.add(next);
  }
  return ids;
}

export function recogniseShims(set: ShimSet, snapshot: CatalogSnapshot): Recognition {
  const owns = byShim(set, snapshot);
  const objects = union(owns);
  const incomplete = NEEDED.some((query) => coverageIncomplete(snapshot, query));
  const installed = owns.map(({ shim, version, unmarked, objects: own }): InstalledShim => {
    const { dependents, held } = dependentsOf(own, objects, snapshot);
    // A requirement on a shim is also met by a variant of it.
    // It holds through a shim that is not installed: what that one relied on stays relied on.
    const required = owns.some((other) => {
      if (other.shim === shim) return false;
      const needed = requirements(other.shim, set);
      return needed.has(shim.id) || (shim.variant_of !== null && needed.has(shim.variant_of));
    });
    const state =
      shim.version > version
        ? "outdated"
        : dependents.length > 0 || held || unmarked || required || incomplete
          ? "in-use"
          : "removable";
    const variant = shim.variant_of === null ? {} : { variant_of: shim.variant_of };
    return { id: shim.id, ...variant, version, shipped_version: shim.version, state, dependents };
  });
  return { objects, installed };
}
