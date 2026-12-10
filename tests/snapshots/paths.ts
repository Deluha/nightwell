// The fixture snapshots' files and how they are regenerated: one home for tests and scripts.
// One definition per variant, keyed by PostgreSQL major; PostgreSQL 17 is the primary snapshot.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

export type SnapshotMajor = 17 | 15;
export const PRIMARY_MAJOR: SnapshotMajor = 17;

export interface SnapshotVariant {
  major: SnapshotMajor;
  /** The fixture pin (in fixture/versions.env) of the database image this variant boots. */
  pin: string;
  snapshot: string;
  provenance: string;
  command: string;
}

type VariantsByMajor = { readonly [M in SnapshotMajor]: SnapshotVariant & { readonly major: M } };

/** The variants by major; each is keyed by its own `major` field, so key and field cannot differ. */
export const SNAPSHOT_VARIANTS: VariantsByMajor = {
  17: {
    major: 17,
    pin: "PG17_DB",
    snapshot: "tests/snapshots/fixture-pg17.json",
    provenance: "tests/snapshots/fixture-pg17.provenance.json",
    command: "npm run snapshot:fixture",
  },
  15: {
    major: 15,
    pin: "PG15_DB",
    snapshot: "tests/snapshots/fixture-pg15.json",
    provenance: "tests/snapshots/fixture-pg15.provenance.json",
    command: "npm run snapshot:fixture -- --pg 15",
  },
};

/** The majors that have a snapshot variant. */
export const SNAPSHOT_MAJORS: readonly number[] = Object.values(SNAPSHOT_VARIANTS).map(
  (variant) => variant.major,
);

/** The variant named by `--pg <major>` on the command line (default: the primary); else throws. */
export function variantFromArgs(): SnapshotVariant {
  const { values } = parseArgs({
    options: { pg: { type: "string", default: String(PRIMARY_MAJOR) } },
  });
  const variant = Object.values(SNAPSHOT_VARIANTS).find((v) => String(v.major) === values.pg);
  if (variant === undefined) {
    throw new Error(`--pg takes ${SNAPSHOT_MAJORS.join(" or ")}, not ${values.pg}`);
  }
  return variant;
}

/** The pinned images in fixture/versions.env, by pin name: the one parser of that file. */
export function pinnedImages(): Record<string, string> {
  return Object.fromEntries(
    readFileSync("fixture/versions.env", "utf8")
      .split("\n")
      .filter((line) => /^[A-Z0-9_]+=/.test(line))
      .map((line) => line.split("=") as [string, string]),
  );
}

/** The primary snapshot's files. */
export const SNAPSHOT_PATH = SNAPSHOT_VARIANTS[PRIMARY_MAJOR].snapshot;
/** Fixed, so regenerating on an unchanged fixture changes no byte of the file. */
export const CREATED_AT = "2026-01-01T00:00:00.000Z";
