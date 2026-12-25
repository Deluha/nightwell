import { afterEach, describe, expect, test, vi } from "vitest";
import { openLockfile, type LockedDependency } from "../../src/codescan/lockfiles.ts";

const SDK = "@supabase/supabase-js";
const dependency: LockedDependency = {
  name: SDK,
  declaredAs: SDK,
  source: "registry",
  range: null,
};
const wide: Record<string, unknown> = { version: "2.0.0" };
for (let i = 0; i < 1000; i++) wide[`k${i}`] = 1;

afterEach(() => {
  vi.restoreAllMocks();
});

function open(text: string, path: string) {
  const result = openLockfile(text, path);
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

describe("what one unit costs after the lockfile is parsed", () => {
  test.each([
    { lockfileVersion: 3, packages: { "": {}, [`node_modules/${SDK}`]: wide } },
    { lockfileVersion: 1, dependencies: { [SDK]: wide } },
  ])("copies no entry of a package-lock.json (%#)", (document) => {
    const lockfile = open(JSON.stringify(document), "package-lock.json");
    const entries = vi.spyOn(Object, "entries");
    for (let i = 0; i < 10; i++) {
      const read = lockfile("", [dependency]);
      expect(read.ok && read.value.get(SDK)).toBe("2.0.0");
    }
    expect(entries).not.toHaveBeenCalled();
  });

  test("copies no workspace entry of a bun.lock", () => {
    const document = {
      lockfileVersion: 1,
      workspaces: { "": {}, a: { ...wide, name: "a" } },
      packages: { [SDK]: [`${SDK}@2.0.0`] },
    };
    const lockfile = open(JSON.stringify(document), "bun.lock");
    const entries = vi.spyOn(Object, "entries");
    const read = lockfile("a", [dependency]);
    expect(read.ok && read.value.get(SDK)).toBe("2.0.0");
    expect(entries).not.toHaveBeenCalled();
  });

  test("does not examine a reference of a bun.lock that no package has", () => {
    const long = "x".repeat(1_000_000);
    const document = {
      lockfileVersion: 1,
      workspaces: { "": {} },
      packages: { [SDK]: [`${SDK}@${long}`] },
    };
    const lockfile = open(JSON.stringify(document), "bun.lock");
    const slice = vi.spyOn(String.prototype, "lastIndexOf");
    lockfile("", [dependency]);
    expect(slice.mock.contexts.filter((text) => String(text).length > 1000)).toEqual([]);
  });

  test.each(["r".repeat(900_000), `${"r".repeat(900_000)}@1`])(
    "reads a yarn.lock resolution once for all descriptors of its block (%#)",
    (resolution) => {
      const header = Array.from({ length: 60_000 }, (_, i) => `a@${i}`).join(", ");
      const text = `__metadata:\n  version: 8\n"${header}":\n  version: 1.0.0\n  resolution: ${resolution}\n`;
      const start = performance.now();
      open(text, "yarn.lock");
      expect(performance.now() - start).toBeLessThan(2000);
    },
  );
});
