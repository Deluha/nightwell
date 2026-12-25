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

describe("framework aliases", () => {
  const manifest = (name: string) => entry({ devDependencies: { [name]: "1" } });
  const files = new Set([
    "kit/src/lib/index.ts",
    "kit/src/lib/db.ts",
    "three/utils/a.ts",
    "four/app/utils/a.ts",
    "four/utils/a.ts",
    "four/server/s.ts",
    "bare/src/lib/db.ts",
  ]);
  const packages = new Map([
    ["kit", manifest("@sveltejs/kit")],
    ["three", manifest("nuxt")],
    ["four", manifest("nuxt")],
    ["bare", manifest("vite")],
  ]);
  const own: Aliases = {
    baseUrl: null,
    pathsBase: "four",
    paths: [{ prefix: "~/", suffix: "", targets: ["utils/*"] }],
  };
  const resolved = createResolver({
    files,
    packages,
    aliases: new Map(),
    importMaps: new Map(),
  });

  test.each([
    ["kit/src/p.ts", "$lib", module("kit/src/lib/index.ts")],
    ["kit/src/p.ts", "$lib/db", module("kit/src/lib/db.ts")],
    ["three/p.ts", "~/utils/a", module("three/utils/a.ts")],
    ["three/p.ts", "@/utils/a", module("three/utils/a.ts")],
    ["four/app/p.ts", "~/utils/a", module("four/app/utils/a.ts")],
    ["four/app/p.ts", "~~/server/s", module("four/server/s.ts")],
    ["four/app/p.ts", "@@/utils/a", module("four/utils/a.ts")],
    ["bare/src/p.ts", "$lib/db", null],
    ["kit/src/p.ts", "~/utils/a", null],
    ["three/p.ts", "~//etc/passwd", null],
  ])("from %s resolves %s", (from, specifier, expected) => {
    const found = resolved(from, specifier);
    expect(found?.kind === "module" ? found : null).toEqual(expected);
  });

  test("gives way to the paths of a configuration", () => {
    const configured = createResolver({
      files: new Set([...files, "four/utils/b.ts", "four/app/b.ts"]),
      packages,
      aliases: new Map([["four", own]]),
      importMaps: new Map(),
    });
    expect(configured("four/p.ts", "~/b")).toEqual(module("four/utils/b.ts"));
  });
});

describe("patterns of the project", () => {
  const exporting = (target: string) =>
    createResolver({
      files: new Set(["pkg/a/a.ts"]),
      packages: new Map([["pkg", entry({ name: "p", exports: { "./*": target } })]]),
      aliases: new Map(),
      importMaps: new Map(),
    });

  test("fill every `*` of an exports target", () => {
    expect(exporting("./*/*.ts")("x.ts", "p/a")).toEqual(module("pkg/a/a.ts"));
  });

  test("leave a target that would be longer than a path unfilled", () => {
    const resolved = exporting("*".repeat(1_000_000));
    expect(resolved("x.ts", `p/${"m".repeat(190)}`)).toBeNull();
    // Within the limit as written, beyond it once filled.
    expect(exporting("*".repeat(4000))("x.ts", `p/${"m".repeat(190)}`)).toBeNull();
  });
});

describe("exports patterns", () => {
  const files = new Set(["pkg/any/a.ts", "pkg/features/a.ts", "pkg/scripts/a.ts", "pkg/b.ts"]);
  const resolving = (exports: Record<string, unknown>, capped?: (manifest: string) => void) => {
    const packages = new Map([["pkg", entry({ name: "p", exports })]]);
    return createResolver({
      files,
      packages,
      aliases: new Map(),
      importMaps: new Map(),
      ...(capped && { capped }),
    });
  };
  const general = ["./*", "./b.ts"] as const;
  const specific = ["./features/*", "./features/*.ts"] as const;
  const longer = ["./features/*.js", "./scripts/*.ts"] as const;

  test.each([[[general, specific]], [[specific, general]]])(
    "take the most specific key, listed as %j",
    (entries) => {
      expect(resolving(Object.fromEntries(entries))("u.ts", "p/features/a")).toEqual(
        module("pkg/features/a.ts"),
      );
    },
  );

  test("take the longer of two keys with one base", () => {
    for (const entries of [
      [specific, longer],
      [longer, specific],
    ]) {
      expect(resolving(Object.fromEntries(entries))("u.ts", "p/features/a.js")).toEqual(
        module("pkg/scripts/a.ts"),
      );
    }
  });

  test.each([
    ["p/b", { "./*": "./*.ts", "./b": null }],
    ["p/features/a", { "./*": "./*.ts", "./features/*": null }],
    ["p/features/a", { "./features/*": null, "./*": "./*.ts" }],
    ["p/b", { ".": "./b.ts", "./b": null }],
    ["p", { ".": null, "./b": "./b.ts" }],
  ])("resolve %s, which %j excludes, to nothing", (specifier, exports) => {
    expect(resolving(exports)("u.ts", specifier)).toBeNull();
  });

  test("look in the package for a subpath that no key names", () => {
    expect(resolving({ ".": "./x.ts" })("u.ts", "p/b")).toEqual(module("pkg/b.ts"));
  });

  const many = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`./k${i}/*`, "./*.ts"]));

  test("are cut at a limit that is said, and are read once", () => {
    const cut: string[] = [];
    const resolve = resolving(many(20_000), (manifest) => cut.push(manifest));
    // Read at each of these, the keys take many times the limit.
    const started = performance.now();
    for (let i = 0; i < 2_000; i++) resolve("u.ts", `p/z${i}`);
    expect(performance.now() - started).toBeLessThan(2000);
    // The longest keys come first, so `k10000` to `k10999` are the thousand that are kept.
    expect(resolve("u.ts", "p/k10999/b")).toEqual(module("pkg/b.ts"));
    expect(resolve("u.ts", "p/k11000/b")).toBeNull();
    expect(new Set(cut)).toEqual(new Set(["pkg/package.json"]));
    const whole: string[] = [];
    resolving(many(1000), (manifest) => whole.push(manifest))("u.ts", "p/z");
    expect(whole).toEqual([]);
  });
});

// The expected values are what Node 22.24.0 gives: each `exports` was written to the manifest of a
// package in a `node_modules`, and both `import.meta.resolve` and `require.resolve` were called for the
// specifier. A path either of them gives is expected; null where both give
// ERR_PACKAGE_PATH_NOT_EXPORTED.
describe("exports, as Node resolves them", () => {
  const files = new Set(
    ["src/y", "src/x/y", "x/y", "d4/x", "d4/y", "d5/x", "d5/y", "d5/a", "index"].map(
      (path) => `pkg/${path}.ts`,
    ),
  );
  const under = { "./*": "./src/*.ts" };
  const stars = { "./*.js": "./d4/*.ts", "./x*.js": "./d5/*.ts" };
  const nothing = { import: null, default: null };
  const only = (value: unknown): object => ({ ...under, "./x/*": value });
  const resolves = (specifier: string, exports: object, expected: string | null): void => {
    const resolve = createResolver({
      files,
      packages: new Map([["pkg", entry({ name: "p", exports })]]),
      aliases: new Map(),
      importMaps: new Map(),
    });
    expect(resolve("u.ts", specifier)).toEqual(
      expected === null ? null : module(`pkg/${expected}.ts`),
    );
  };

  test.each<[string, object, string | null]>([
    ["p/x.js", stars, "d4/x"],
    ["p/xa.js", stars, "d5/a"],
    ["p/x/y", { ...under, "./x/*": nothing }, null],
    ["p/y", { ...under, "./x/*": nothing }, "src/y"],
    [
      "p/x/y",
      { ...under, "./x/*": { import: { browser: "./d5/*.ts" }, default: "./d4/*.ts" } },
      "d4/y",
    ],
    ["p/x/y", { ...under, "./x/*": [null, "./d4/*.ts"] }, "d4/y"],
    ["p/x/y", { ...under, "./x/*": [] }, null],
    ["p/x/y", { ...under, "./x/y": { default: null } }, null],
    ["p", nothing, null],
    ["p/x/y", only({ node: "./d4/*.ts", default: null }), "d4/y"],
    ["p/x/y", only({ require: "./d4/*.ts", default: null }), "d4/y"],
    ["p/x/y", only({ import: null, require: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only({ require: null, default: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only({ node: { import: "./d4/*.ts" }, default: null }), "d4/y"],
    ["p/x/y", only({ node: { import: null }, default: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only({ module: null, default: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only({ default: null, node: "./d4/*.ts" }), null],
    ["p/x/y", only({ node: null, default: "./d4/*.ts" }), null],
    ["p/x/y", only({ require: "./d5/*.ts", node: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only(["pkg", "./d4/*.ts"]), "d4/y"],
    ["p/x/y", only([{ import: "pkg" }, "./d4/*.ts"]), "d4/y"],
    ["p/x/y", only(["pkg", null]), null],
    ["p/x/y", only({ default: ["pkg"], node: "./d4/*.ts" }), null],
    ["p/x/y", only({ types: "./d5/*.d.ts", require: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only({ require: "./d4/*.ts", types: "./d5/*.d.ts" }), "d4/y"],
    ["p/x/y", only({ node: "./d4/*.ts", default: "pkg" }), "d4/y"],
    ["p/x/y", only({ node: "pkg", require: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only({ "module-sync": "./d4/*.ts", default: null }), "d4/y"],
    ["p/x/y", only({ "node-addons": "./d4/*.ts", default: null }), "d4/y"],
    ["p/x/y", only({ "module-sync": null, default: "./d4/*.ts" }), null],
    ["p/x/y", only({ "node-addons": null, default: "./d4/*.ts" }), null],
    ["p/x/y", only({ import: null, default: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only({ import: [null], default: "./d4/*.ts" }), "d4/y"],
    ["p/x/y", only({ import: null, require: null, default: "./d4/*.ts" }), null],
  ])("%s with %j", (specifier, exports, expected) => {
    resolves(specifier, exports, expected);
  });

  // Node refuses a target that does not start `./`.
  test("links a plain target without `./`, unlike Node", () => {
    resolves("p/x/y", only("index.ts"), "index");
  });

  // Node's two loaders give only the path of `require`, where there is one.
  test.each<[object, string]>([
    [{ types: "./d5/*.d.ts", require: "./d4/*.ts" }, "d4/y.ts"],
    [{ require: "./d4/*.ts", types: "./d5/*.d.ts" }, "d4/y.ts"],
    [{ types: "./d5/*.d.ts", default: null }, "d5/y.d.ts"],
    [{ types: "./d5/*", require: "./d4/*" }, "d4/y.ts"],
    [{ types: "./d5/*.js", require: "./d4/*.js" }, "d4/y.ts"],
    [{ types: "./d5/*.d.cts", require: "./d4/*.ts" }, "d4/y.ts"],
    [{ types: "./d5/*.d.ts", default: "d4/*.ts" }, "d4/y.ts"],
    [{ default: { types: "./d5/*.d.ts" }, node: "./d4/*.ts" }, "d4/y.ts"],
    [[{ types: "./d5/*.d.ts" }, "./d4/*.ts"], "d4/y.ts"],
  ])("takes a declaration only where it is the one path: %j", (value, expected) => {
    const resolve = createResolver({
      files: new Set([...files, "pkg/d5/y.d.ts"]),
      packages: new Map([["pkg", entry({ name: "p", exports: only(value) })]]),
      aliases: new Map(),
      importMaps: new Map(),
    });
    expect(resolve("u.ts", "p/x/y")).toEqual(module(`pkg/${expected}`));
  });

  // Node does not know these conditions, so it excludes both; they often name the sources.
  test.each(["types", "module"])("links `%s` before a null, unlike Node", (name) => {
    resolves("p/x/y", only({ [name]: "./d4/*.ts", default: null }), "d4/y");
  });
});
