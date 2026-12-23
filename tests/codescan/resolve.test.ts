import { describe, expect, test } from "vitest";
import { parseImportMap, type ImportMap } from "../../src/codescan/import-maps.ts";
import {
  createResolver,
  nearest,
  packageNameOf,
  readPackageEntry,
  type PackageEntry,
  type ResolveProject,
} from "../../src/codescan/resolve.ts";
import type { Aliases } from "../../src/codescan/tsconfig.ts";

const entry = (value: unknown): PackageEntry => {
  const read = readPackageEntry(JSON.stringify(value));
  if (read === null) throw new Error("not a manifest");
  return read;
};

const importMap = (value: unknown): ImportMap => {
  const read = parseImportMap(JSON.stringify(value), "fn/deno.json");
  if (!read.ok) throw new Error(read.reason);
  return read.value;
};

const aliases: Aliases = {
  baseUrl: "app",
  pathsBase: "app",
  paths: [
    { prefix: "exact", suffix: null, targets: ["lib/x"] },
    { prefix: "@/", suffix: "", targets: ["gone/*", "lib/*"] },
  ],
};

const project: ResolveProject = {
  files: new Set([
    "index.ts",
    "app/a.ts",
    "app/b.tsx",
    "app/c.js",
    "app/dir/index.ts",
    "app/lib/x.ts",
    "app/C.vue",
    "p/one/src/index.ts",
    "p/one/src/sub.ts",
    "p/two/built.ts",
    "p/two/feature/f.ts",
    "p/three/main.js",
    "shared/s.ts",
  ]),
  aliases: new Map([["app", aliases]]),
  importMaps: new Map([
    ["fn", importMap({ imports: { s: "../shared/s.ts", ext: "npm:pkg@1", out: "../../o.ts" } })],
  ]),
  packages: new Map([
    ["p/one", entry({ name: "one", dependencies: { dep: "1" } })],
    [
      "p/two",
      entry({
        name: "@w/two",
        exports: { ".": { import: "./built.js" }, "./*": "./feature/*.ts" },
      }),
    ],
    ["p/three", entry({ name: "three", main: "main.js" })],
  ]),
};
const resolve = createResolver(project);
const module = (path: string) => ({ kind: "module", path });
const external = (name: string) => ({ kind: "package", name });

describe("createResolver", () => {
  test.each([
    ["./a", module("app/a.ts")],
    ["./a.js", module("app/a.ts")],
    ["./b.js", module("app/b.tsx")],
    ["./c.js", module("app/c.js")],
    ["./dir", module("app/dir/index.ts")],
    ["./C.vue", module("app/C.vue")],
    ["..", module("index.ts")],
    ["./missing", null],
    ["../../outside", null],
    ["exact", module("app/lib/x.ts")],
    ["@/x", module("app/lib/x.ts")],
    ["lib/x", module("app/lib/x.ts")],
    ["one", module("p/one/src/index.ts")],
    ["one/sub", module("p/one/src/sub.ts")],
    ["@w/two", module("p/two/built.ts")],
    ["@w/two/f", module("p/two/feature/f.ts")],
    ["three", module("p/three/main.js")],
    ["left/deep", external("left")],
    ["@s/n/deep", external("@s/n")],
    ["npm:pkg@2/x", external("pkg")],
    ["jsr:@s/n", external("@s/n")],
    ["node:fs", null],
    ["https://example.test/x.js", null],
    ["/absolute", null],
  ])("resolves %s", (specifier, expected) => {
    expect(resolve("app/from.ts", specifier)).toEqual(expected);
  });

  test("uses the import map of the nearest directory only", () => {
    expect(resolve("fn/a.ts", "s")).toEqual(module("shared/s.ts"));
    expect(resolve("fn/a.ts", "ext")).toEqual(external("pkg"));
    expect(resolve("fn/a.ts", "out")).toBeNull();
    expect(resolve("app/a.ts", "s")).toEqual(external("s"));
  });
});

test("reads a manifest's name, entries and declared packages", () => {
  const read = entry({
    name: "../x",
    main: 1,
    devDependencies: { a: "1" },
    peerDependencies: { b: "1" },
  });
  expect(read).toMatchObject({ name: null, main: null });
  expect([...read.declared]).toEqual(["a", "b"]);
  expect(readPackageEntry("[")).toBeNull();
});

test("finds the nearest directory's value and a specifier's package", () => {
  const map = new Map([
    ["", "root"],
    ["a", "a"],
  ]);
  expect(nearest(map, "a/b/c.ts")).toBe("a");
  expect(nearest(map, "b.ts")).toBe("root");
  expect(packageNameOf("./x")).toBeNull();
  expect(packageNameOf("@s")).toBeNull();
});
