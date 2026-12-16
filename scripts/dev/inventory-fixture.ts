// Regenerates the platform inventory of the pinned database image: packs/inventory/<image tag>.json.
// It boots the image on its own temporary stack with no migrations and no seed (a distinct project
// id and ports, so a running fixture is untouched), scans it as `postgres`, derives the inventory,
// writes it canonically and removes the stack. Docker must be running; the image is pulled by digest.
// `--pg 17|15` picks the image (default 17): `npm run inventory:fixture -- --pg 15`.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format, resolveConfig } from "prettier";
import { loadRulePack } from "../../src/engine/pack.ts";
import { deriveInventory } from "../../src/engine/inventory.ts";
import { collectSnapshot } from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { INVENTORY_DIRECTORY, inventoryFileName } from "../../src/model/inventory.ts";
import { FIXTURE_DATABASE_URL } from "../../tests/collect/fixture-url.ts";
import { pinnedImages, variantFromArgs } from "../../tests/snapshots/paths.ts";

const PROJECT_ID = "cellarbook_inventory";
const DB_PORT = 54422;
const SHADOW_PORT = 54420;
const variant = variantFromArgs();
const PIN = variant.pin;
// The fixture's synthetic connection string (its one home: tests/collect/fixture-url.ts), on this
// stack's own port.
const databaseUrl = new URL(FIXTURE_DATABASE_URL);
databaseUrl.port = String(DB_PORT);
const DATABASE_URL = databaseUrl.toString();

const run = (command: string, args: string[], env: NodeJS.ProcessEnv = {}): void => {
  const result = spawnSync(command, args, { stdio: "inherit", env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
};

const pinned = (name: string): string => {
  const image = pinnedImages()[name];
  if (image === undefined) throw new Error(`no pin named ${name} in fixture/versions.env`);
  return image;
};

const image = pinned(PIN);
const manifest = loadRulePack().manifest;
if (!manifest.verified_against.images.includes(image)) {
  throw new Error(`the pack manifest does not list the fixture's pinned image ${image}`);
}

// A config with no migrations and no seed: the fixture's own, with its project id and ports changed.
let config = readFileSync("fixture/supabase/config.jsonc", "utf8");
const replace = (from: string | RegExp, to: string): void => {
  const next = config.replace(from, to);
  if (next === config) throw new Error(`fixture/supabase/config.jsonc has no ${String(from)}`);
  config = next;
};
replace('"project_id": "cellarbook"', `"project_id": "${PROJECT_ID}"`);
replace(/"port": 54322,/, `"port": ${String(DB_PORT)},`);
replace(/"shadow_port": 54320,/, `"shadow_port": ${String(SHADOW_PORT)},`);
replace(/("seed": \{(?:\s|\/\/[^\n]*\n)*)"enabled": true/, '$1"enabled": false');

const workdir = mkdtempSync(join(tmpdir(), "nightwell-inventory-"));
const cli = "node_modules/.bin/supabase";
const env = { SUPABASE_DB_MAJOR_VERSION: String(variant.major) };
let result: string | undefined;
try {
  mkdirSync(join(workdir, "supabase"));
  writeFileSync(join(workdir, "supabase", "config.jsonc"), config);
  run("bash", ["-c", `. scripts/fixture/lib.sh && pull_pinned ${PIN}`]);
  run(cli, ["db", "start", "--workdir", workdir], env);

  const snapshot = await collectSnapshot({ connectionString: DATABASE_URL });
  const inventory = deriveInventory(snapshot, {
    image,
    managedSchemas: manifest.platform.managed_schemas,
  });
  const path = `packs/${INVENTORY_DIRECTORY}/${inventoryFileName(image)}`;
  const options = (await resolveConfig(path)) ?? {};
  mkdirSync(`packs/${INVENTORY_DIRECTORY}`, { recursive: true });
  writeFileSync(path, await format(canonicalJson(inventory), { ...options, parser: "json" }));
  result = `wrote ${path}: ${String(inventory.objects.length)} objects, ${String(inventory.database_grants.length)} database grants`;
} finally {
  spawnSync(cli, ["stop", "--no-backup", "--workdir", workdir], {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  rmSync(workdir, { recursive: true, force: true });
}
console.log(result);
