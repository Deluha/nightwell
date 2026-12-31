import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { loadRulePack as loadDirectory } from "../../src/engine/pack.ts";
import { loadRulePack } from "../../src/index.ts";
import { PACK_FORMAT_VERSIONS } from "../../src/model/rule.ts";
import { capture, fakeCollector, tempDir } from "../cli/harness.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const other = Math.max(...PACK_FORMAT_VERSIONS) + 1;

// A manifest of another format that is wrong for this format's schema as well.
function newerPack(format: unknown = other): string {
  const dir = mkdtempSync(join(tmpdir(), "nightwell-format-"));
  made.push(dir);
  const manifest = { schema_version: 1, pack_format_version: format, added_later: true };
  writeFileSync(join(dir, "manifest.yaml"), JSON.stringify(manifest));
  return dir;
}

const problem = `the pack_format_version is ${other} and this Nightwell reads format ${PACK_FORMAT_VERSIONS.join(", ")}; update Nightwell or the pack`;
const refusal = `"manifest.yaml": ${problem}.`;
const directory = (path: string): URL => pathToFileURL(`${path}/`);

test("an external pack of another format is refused with exit 2", async () => {
  const dir = newerPack();
  expect(() => loadRulePack({ external: dir })).toThrow(refusal);
  const result = await capture(["rules", "list", "--rules", dir]);
  expect(result.code).toBe(2);
  expect(result.err).toContain(`nightwell: ${refusal} Correct the pack in`);
});

test("check refuses an external pack of another format after the baseline, before any scan", async () => {
  const pack = newerPack();
  const cwd = tempDir();
  const collector = fakeCollector();
  const setup = { cwd, env: { DATABASE_URL: "postgresql://stand-in/db" }, api: collector.api };
  const argv = ["check", "--rules", pack, "--update-baseline"];
  const result = await capture(argv, setup);
  expect(result.code).toBe(2);
  expect(result.err).toContain(`nightwell: ${refusal} Correct the pack in`);
  expect(result.out).toBe("");
  expect(collector.calls).toEqual([]);
  expect(existsSync(join(cwd, "nightwell.baseline.json"))).toBe(false);

  // An unreadable baseline is read first, so its error is the one reported.
  writeFileSync(join(cwd, "nightwell.baseline.json"), "{");
  const unreadable = await capture(argv, setup);
  expect(unreadable.code).toBe(2);
  expect(unreadable.err).toContain("name another file with --baseline");
  expect(unreadable.err).not.toContain("pack_format_version");
});

test("a built-in pack of another format is refused with exit 2 and no other advice", async () => {
  const dir = directory(newerPack());
  expect(() => loadDirectory(dir)).toThrow(refusal);
  const loader = { loadRulePack: () => loadDirectory(dir) };
  const external = mkdtempSync(join(tmpdir(), "nightwell-format-"));
  made.push(external);
  const both = {
    loadRulePack: (options?: { external?: string }) => loadDirectory(dir, options?.external),
  };
  const runs = [
    await capture(["rules", "list"], { api: loader }),
    // Before the baseline or the ref is read: the directory here has none and is no repository.
    await capture(["check"], { api: loader }),
    await capture(["check", "--trusted-ref", "main"], { api: loader }),
    await capture(["rules", "list", "--rules", external], { api: both }),
    await capture(["check", "--rules", external], { api: both }),
    await capture(["check", "--trusted-ref", "main", "--rules", external], { api: both }),
    // The collector loads the built-in pack itself, as this stand-in does.
    await capture(["snapshot", "--out", "taken.json"], {
      env: { DATABASE_URL: "postgresql://stand-in/db" },
      api: {
        ...loader,
        collectSnapshot: () => {
          loadDirectory(dir);
          return Promise.reject(new Error("the built-in pack was not refused"));
        },
      },
    }),
  ];
  for (const result of runs) {
    expect(result.code).toBe(2);
    expect(result.err).toBe(`nightwell: ${refusal}\n  ${problem}\n`);
  }
});

test("a whole number of any size is named in the refusal", () => {
  expect(() => loadRulePack({ external: newerPack(1e20) })).toThrow(
    "the pack_format_version is 100000000000000000000 and",
  );
});

test.each(["2", 1.5, null])("a format that is no whole number is left to the schema: %j", (bad) => {
  expect(() => loadRulePack({ external: newerPack(bad) })).toThrow("does not match the");
});
