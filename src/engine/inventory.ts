import { compareText } from "../model/canonical.ts";
import {
  databaseGrantKey,
  defaultPrivilegeSubject,
  grantSubject,
  RELATION_SUBJECT_KINDS,
  subjectKey,
  type Subject,
} from "../model/finding.ts";
import type { PlatformFingerprint, PlatformInventory } from "../model/inventory.ts";
import type { CatalogSnapshot } from "../model/snapshot.ts";

// Derives the platform inventory of a snapshot. The identities are the engine's own (`subjectKey`,
// `grantSubject`), so a later comparison of a scanned database with an inventory uses one key.

/** The fingerprint of a snapshot: the server, its extensions and the newest migration of each service. */
export function fingerprintOf(snapshot: CatalogSnapshot): PlatformFingerprint {
  return {
    server_version_num: snapshot.header.server_version_num,
    extensions: snapshot.extensions
      .map(({ name, version }) => ({ name, version }))
      .sort((a, b) => compareText(a.name, b.name)),
    auth_migration: snapshot.platform_migrations.auth,
    storage_migration: snapshot.platform_migrations.storage,
  };
}

const compareNullable = (a: string | null, b: string | null): number =>
  compareText(a ?? "", b ?? "") || Number(a === null) - Number(b === null);

function compareSubjects(a: Subject, b: Subject): number {
  return (
    compareText(a.kind, b.kind) ||
    compareNullable(a.schema, b.schema) ||
    compareText(a.name, b.name) ||
    compareNullable(a.signature, b.signature) ||
    compareNullable(a.parent, b.parent)
  );
}

/**
 * The inventory a snapshot of a fresh platform database gives: every relation, routine, grant and
 * default privilege in the managed schemas, and every database-level grant.
 */
export function deriveInventory(
  snapshot: CatalogSnapshot,
  options: { image: string; managedSchemas: readonly string[] },
): PlatformInventory {
  const managed = new Set(options.managedSchemas);
  const inManaged = (schema: string | null): boolean => schema !== null && managed.has(schema);
  const found = new Map<string, Subject>();
  const add = (subject: Subject): void => {
    found.set(subjectKey(subject), subject);
  };

  for (const relation of snapshot.relations) {
    if (relation.kind === "sequence" || !inManaged(relation.schema)) continue;
    add({
      kind: RELATION_SUBJECT_KINDS[relation.kind],
      schema: relation.schema,
      name: relation.name,
      signature: null,
      parent: null,
    });
  }
  for (const routine of snapshot.routines) {
    if (!inManaged(routine.schema)) continue;
    add({
      kind: "function",
      schema: routine.schema,
      name: routine.name,
      signature: routine.signature,
      parent: null,
    });
  }
  for (const grant of snapshot.grants) {
    if (grant.on === "database") continue;
    if (inManaged(grant.on === "schema" ? grant.name : grant.schema)) add(grantSubject(grant));
  }
  for (const entry of snapshot.default_privileges) {
    if (inManaged(entry.schema)) add(defaultPrivilegeSubject(entry));
  }

  const databaseGrants = new Map<string, { grantee: string; privilege: string }>();
  for (const grant of snapshot.grants) {
    if (grant.on !== "database") continue;
    databaseGrants.set(databaseGrantKey(grant), {
      grantee: grant.grantee,
      privilege: grant.privilege,
    });
  }

  return {
    inventory_format_version: 1,
    image: options.image,
    fingerprint: fingerprintOf(snapshot),
    objects: [...found.values()].sort(compareSubjects),
    database_grants: [...databaseGrants.values()].sort(
      (a, b) => compareText(a.grantee, b.grantee) || compareText(a.privilege, b.privilege),
    ),
  };
}
