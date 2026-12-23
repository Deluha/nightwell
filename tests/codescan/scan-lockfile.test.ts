import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import * as lockfiles from "../../src/codescan/lockfiles.ts";
import { scanProject } from "../../src/codescan/scan.ts";
import { loadCodePack } from "../../src/engine/pack.ts";

vi.mock("../../src/codescan/lockfiles.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof lockfiles>();
  return { ...actual, openLockfile: vi.fn(actual.openLockfile) };
});

const pack = loadCodePack().code;
const SDK = "@supabase/supabase-js";
const made: string[] = [];
afterEach(() => {
  vi.mocked(lockfiles.openLockfile).mockClear();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A workspace whose units all depend on the SDK and share one lockfile. */
function workspace(units: number): string {
  const root = mkdtempSync(join(tmpdir(), "nightwell-lock-"));
  made.push(root);
  const write = (path: string, value: unknown): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify(value));
  };
  const dependencies = { [SDK]: "^2" };
  const packages: Record<string, object> = { [`node_modules/${SDK}`]: { version: "2.4.1" } };
  write("package.json", { workspaces: ["apps/*"] });
  for (let i = 0; i < units; i++) {
    write(`apps/a${i}/package.json`, { dependencies });
    packages[`apps/a${i}`] = {};
  }
  write("package-lock.json", { lockfileVersion: 3, packages });
  return root;
}

test("parses a lockfile once, however many units use it", async () => {
  const result = await scanProject({ root: workspace(20), pack, ignore: [] });
  const locked = result.code?.units.filter((unit) => unit.sdk_packages[0]?.locked === "2.4.1");
  expect(locked).toHaveLength(20);
  expect(lockfiles.openLockfile).toHaveBeenCalledTimes(1);
});

test("stops between the units that read the lockfile", async () => {
  const controller = new AbortController();
  const { openLockfile } = await vi.importActual<typeof lockfiles>(
    "../../src/codescan/lockfiles.ts",
  );
  vi.mocked(lockfiles.openLockfile).mockImplementationOnce((text, path) => {
    controller.abort();
    return openLockfile(text, path);
  });
  const root = workspace(3);
  const pending = scanProject({ root, pack, ignore: [], signal: controller.signal });
  await expect(pending).rejects.toThrow("The scan was cancelled.");
});

test("sees an abort that arrives while the last unit is read", async () => {
  const controller = new AbortController();
  const { openLockfile } = await vi.importActual<typeof lockfiles>(
    "../../src/codescan/lockfiles.ts",
  );
  vi.mocked(lockfiles.openLockfile).mockImplementationOnce((text, path) => {
    setImmediate(() => {
      controller.abort();
    });
    return openLockfile(text, path);
  });
  const pending = scanProject({ root: workspace(1), pack, ignore: [], signal: controller.signal });
  await expect(pending).rejects.toThrow("The scan was cancelled.");
});
