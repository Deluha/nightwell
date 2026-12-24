import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { NO_PATTERNS } from "../../src/codescan/facts.ts";
import { scanProject } from "../../src/codescan/scan.ts";
import { loadCodePack } from "../../src/engine/pack.ts";

const limit = vi.hoisted(() => ({ nodes: 0 }));
vi.mock("../../src/codescan/track.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/codescan/track.ts")>()),
  get MAX_PROJECT_NODES() {
    return limit.nodes;
  },
}));

const root = mkdtempSync(join(tmpdir(), "nightwell-limit-"));
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("declared types count toward the project's limit", async () => {
  writeFileSync(join(root, "a.ts"), "export type Json = 1;\nexport type Database = 2;\n");
  const scan = async (names: string[]) => {
    const types = names.map((name) => ({ exact: name }));
    const patterns = { ...NO_PATTERNS, types };
    const result = await scanProject({ root, pack: loadCodePack().code, patterns, ignore: [] });
    return result.coverage.map((entry) => entry.status);
  };
  // The least limit that the file's other facts fit.
  while ((await scan([])).length > 0) limit.nodes++;
  expect(await scan(["Json"])).toEqual(["limit-exceeded"]);
});
