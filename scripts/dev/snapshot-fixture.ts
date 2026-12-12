// Regenerates the committed snapshot of the running fixture and its provenance: PostgreSQL 17 by
// default (tests/snapshots/fixture-pg17.json), or the variant given with `--pg 15`. Snapshots are
// generated, never hand-written. Run `npm run fixture:start` (with `-- --pg 15` for the variant)
// first, and `npm run snapshot:fixture` (`-- --pg 15`) after an intended change.
import { readFileSync, writeFileSync } from "node:fs";
import { format, resolveConfig } from "prettier";
import { collectSnapshot } from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { FIXTURE_DATABASE_URL } from "../../tests/collect/fixture-url.ts";
import { CREATED_AT, pinnedImages, variantFromArgs } from "../../tests/snapshots/paths.ts";

const variant = variantFromArgs();
const { snapshot: SNAPSHOT_PATH, provenance: PROVENANCE_PATH, command: SNAPSHOT_COMMAND } = variant;

const snapshot = await collectSnapshot({ connectionString: FIXTURE_DATABASE_URL });
const major = Math.floor(snapshot.header.server_version_num / 10000);
if (major !== variant.major) {
  throw new Error(
    `the running fixture is PostgreSQL ${String(major)}, not ${String(variant.major)}: ` +
      `start it with --pg ${String(variant.major)}`,
  );
}
snapshot.header.created_at = CREATED_AT;

const images = pinnedImages();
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
