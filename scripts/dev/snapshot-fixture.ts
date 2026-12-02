// Regenerates the committed primary snapshot of the running fixture (PostgreSQL 17):
// tests/snapshots/fixture-pg17.json and its provenance. Snapshots are generated, never hand-written.
// Run `npm run fixture:start` first, and `npm run snapshot:fixture` after an intended change.
import { readFileSync, writeFileSync } from "node:fs";
import { format, resolveConfig } from "prettier";
import { collectSnapshot } from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { FIXTURE_DATABASE_URL } from "../../tests/collect/fixture-url.ts";
import {
  CREATED_AT,
  PROVENANCE_PATH,
  SNAPSHOT_COMMAND,
  SNAPSHOT_PATH,
} from "../../tests/snapshots/paths.ts";

const snapshot = await collectSnapshot({ connectionString: FIXTURE_DATABASE_URL });
const major = Math.floor(snapshot.header.server_version_num / 10000);
if (major !== 17) {
  throw new Error(`the primary snapshot is taken on PostgreSQL 17, not ${String(major)}`);
}
snapshot.header.created_at = CREATED_AT;

const images = Object.fromEntries(
  readFileSync("fixture/versions.env", "utf8")
    .split("\n")
    .filter((line) => /^[A-Z0-9_]+=/.test(line))
    .map((line) => line.split("=") as [string, string]),
);
const cli = (
  JSON.parse(readFileSync("node_modules/supabase/package.json", "utf8")) as { version: string }
).version;

// Canonical JSON, then laid out the way `prettier --check .` expects; the content is unchanged.
const config = (await resolveConfig(SNAPSHOT_PATH)) ?? {};
const written = (value: unknown): Promise<string> =>
  format(canonicalJson(value), { ...config, parser: "json" });

writeFileSync(SNAPSHOT_PATH, await written(snapshot));
writeFileSync(
  PROVENANCE_PATH,
  await written({
    command: SNAPSHOT_COMMAND,
    cli_version: cli,
    images,
    server_version_num: snapshot.header.server_version_num,
    date: new Date().toISOString().slice(0, 10),
    tool_version: snapshot.header.tool_version,
  }),
);
console.log(`wrote ${SNAPSHOT_PATH} and ${PROVENANCE_PATH}`);
