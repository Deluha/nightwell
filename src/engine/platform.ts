import type { DeploymentBasis, InventoryState } from "../model/enumerations.ts";
import type { PlatformInventory } from "../model/inventory.ts";
import type { PlatformReport } from "../model/report.ts";
import type { PackManifest } from "../model/rule.ts";
import type { CatalogSnapshot } from "../model/snapshot.ts";
import { fingerprintOf } from "./inventory.ts";

/** The server's major version; `server_version_num` is major times 10000 plus the rest. */
const majorOf = (serverVersionNum: number): number => Math.floor(serverVersionNum / 10000);

/** True when the coverage of a query is not complete: its rows are lacking in part or whole. */
export const coverageIncomplete = (snapshot: CatalogSnapshot, query: string): boolean =>
  snapshot.coverage.some((entry) => entry.query === query && entry.status !== "complete");

/** Compares only what the snapshot read: the server, the inventory's extensions, and each migration it read. */
function compare(
  snapshot: CatalogSnapshot,
  inventory: PlatformInventory,
): { equal: boolean; unread: DeploymentBasis[] } {
  const scanned = fingerprintOf(snapshot);
  const known = inventory.fingerprint;
  const unread: DeploymentBasis[] = [];
  // An extension the user installed is not the platform's: only the inventory's own are compared. An
  // extension missing from an incomplete read is told apart by the caller, which does not compare then.
  const installed = new Map(scanned.extensions.map(({ name, version }) => [name, version]));
  let equal =
    scanned.server_version_num === known.server_version_num &&
    known.extensions.every(({ name, version }) => installed.get(name) === version);
  const migration = (
    read: string | null,
    expected: string | null,
    query: string,
    basis: DeploymentBasis,
  ): void => {
    if (coverageIncomplete(snapshot, query)) unread.push(basis);
    else equal &&= read === expected;
  };
  migration(
    scanned.auth_migration,
    known.auth_migration,
    "auth-migration",
    "auth-migration-unread",
  );
  migration(
    scanned.storage_migration,
    known.storage_migration,
    "storage-migration",
    "storage-migration-unread",
  );
  return { equal, unread };
}

/**
 * The inventory of the server's major version, else the one of the nearest major (the newer on a tie),
 * with its comparison. Among inventories of one major, one that fingerprints equal is preferred;
 * otherwise the last listed.
 */
function select(
  snapshot: CatalogSnapshot,
  inventories: readonly PlatformInventory[],
): { inventory: PlatformInventory; equal: boolean; unread: DeploymentBasis[] } | null {
  const major = majorOf(snapshot.header.server_version_num);
  const majorOfInventory = (inventory: PlatformInventory): number =>
    majorOf(inventory.fingerprint.server_version_num);
  const distance = (inventory: PlatformInventory): number =>
    Math.abs(majorOfInventory(inventory) - major);
  const nearest = Math.min(...inventories.map(distance));
  const candidates = inventories.filter((inventory) => distance(inventory) === nearest);
  const newest = Math.max(...candidates.map(majorOfInventory));
  const compared = candidates
    .filter((inventory) => majorOfInventory(inventory) === newest)
    .map((inventory) => ({ inventory, ...compare(snapshot, inventory) }));
  return compared.find(({ equal }) => equal) ?? compared.at(-1) ?? null;
}

/**
 * Whether every schema and role of the platform's signature is there. No shim creates all of them, so
 * such a database is the platform, and a shim's marker takes nothing away from it.
 */
export function carriesSignature(snapshot: CatalogSnapshot, manifest: PackManifest): boolean {
  const { schemas, roles } = manifest.platform.signature;
  return (
    schemas.every((name) => snapshot.schemas.some((schema) => schema.name === name)) &&
    roles.every((name) => snapshot.roles.some((role) => role.name === name))
  );
}

/**
 * What kind of database the snapshot is, and which platform inventory, if any, applies to it. Pure: the
 * snapshot's signals, the manifest's signature and the inventories decide, nothing else. A schema or
 * role in `shimmed` is a recognised shim's and no sign of the platform.
 */
export function detectPlatform(
  snapshot: CatalogSnapshot,
  manifest: PackManifest,
  inventories: readonly PlatformInventory[] = [],
  shimmed: { schemas: ReadonlySet<string>; roles: ReadonlySet<string> } = {
    schemas: new Set(),
    roles: new Set(),
  },
): { platform: PlatformReport; inventory: PlatformInventory | null } {
  const { schemas, roles } = manifest.platform.signature;
  const schemasPresent = new Set(snapshot.schemas.map((schema) => schema.name));
  const rolesPresent = new Set(snapshot.roles.map((role) => role.name));
  const basis: DeploymentBasis[] = ["signature-schemas", "signature-roles"];
  const done = (
    deployment: PlatformReport["deployment"],
    more: DeploymentBasis[] = [],
    inventory: PlatformInventory | null = null,
    state: InventoryState = "none",
  ) => ({
    platform: {
      deployment,
      basis: [...basis, ...more],
      inventory: state,
      hosted_reference: manifest.platform.hosted_reference,
    },
    inventory,
  });

  if (coverageIncomplete(snapshot, "schemas") || coverageIncomplete(snapshot, "roles"))
    return done("unknown");
  const present = carriesSignature(snapshot, manifest)
    ? schemas.length + roles.length
    : schemas.filter((name) => schemasPresent.has(name) && !shimmed.schemas.has(name)).length +
      roles.filter((name) => rolesPresent.has(name) && !shimmed.roles.has(name)).length;
  if (present === 0) return done("not-supabase");
  if (present < schemas.length + roles.length) return done("unknown");

  const hosted = snapshot.header.platform_host;
  const deployment = hosted ? "hosted" : "self-hosted-or-local";
  if (hosted) basis.push("platform-host");
  const chosen = select(snapshot, inventories);
  if (chosen === null) return done(deployment);
  // An extension left out of the read looks like one the inventory lists but the database lacks, so
  // neither state can be claimed; no inventory is applied, which reports no more than a full read would.
  if (coverageIncomplete(snapshot, "extensions")) return done(deployment, chosen.unread);
  // An equal fingerprint holds the same server version, so the same major.
  return done(deployment, chosen.unread, chosen.inventory, chosen.equal ? "matched" : "differs");
}
