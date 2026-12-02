// The primary snapshot's files and how they are regenerated: one home for the tests and the script.
export const SNAPSHOT_PATH = "tests/snapshots/fixture-pg17.json";
export const PROVENANCE_PATH = "tests/snapshots/fixture-pg17.provenance.json";
export const SNAPSHOT_COMMAND = "npm run snapshot:fixture";
/** Fixed, so regenerating on an unchanged fixture changes no byte of the file. */
export const CREATED_AT = "2026-01-01T00:00:00.000Z";
