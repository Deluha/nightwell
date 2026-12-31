import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { MAX_CONFIG_TOTAL_BYTES } from "../../src/codescan/project-config.ts";
import { scanProject, type Scan } from "../../src/codescan/scan.ts";
import { matchSdkManifest } from "../../src/codescan/manifests.ts";
import { MAX_FILE_BYTES, MAX_LOCKFILE_BYTES } from "../../src/codescan/walk.ts";
import { loadCodePack } from "../../src/engine/pack.ts";
import { RuntimeError } from "../../src/model/errors.ts";

const WINDOWS = process.platform === "win32";
const pack = loadCodePack().code;
const SDK = "@supabase/supabase-js";
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string | Buffer> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "nightwell-scan-"));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const scan = (root: string, ignore: string[] = []): Promise<Scan> =>
  scanProject({ root, pack, ignore });
const details = (result: Scan): string[] =>
  result.coverage.map((entry) => `${entry.status} ${entry.detail ?? ""}`);
const json = (value: unknown): string => JSON.stringify(value);

describe("scanProject", () => {
  test("bounds the configuration files it keeps, all of them together", async () => {
    // Each a little under half the bound, so the third does not fit and a small one still does.
    const large = `# ${"x".repeat(MAX_CONFIG_TOTAL_BYTES / 2 - 100)}\n`;
    const root = tree({
      "a/supabase/config.toml": large,
      "b/supabase/config.toml": large,
      "c/supabase/config.toml": large,
      "d/supabase/config.toml": 'project_id = "d"\n',
    });
    const { projectConfig } = await scan(root);
    expect(projectConfig.files.map(({ file }) => file)).toEqual(
      ["a", "b", "d"].map((name) => `${name}/supabase/config.toml`),
    );
    expect(projectConfig.status).toBe("incomplete");
    const reason = `over ${MAX_CONFIG_TOTAL_BYTES} bytes of configuration files in the project`;
    expect(projectConfig.coverage).toEqual([
      {
        query: "project-config",
        status: "limit-exceeded",
        rows: 1,
        detail: `${reason}: c/supabase/config.toml`,
      },
    ]);
  });

  test("reads a monorepo's units, their locked versions and its sources", async () => {
    const root = tree({
      "package.json": json({ name: "mono", workspaces: ["apps/*"] }),
      "apps/web/package.json": json({
        name: "web",
        dependencies: { [SDK]: "^2.0.0", left: "1.0.0" },
        peerDependencies: { [SDK]: "^2.0.0" },
      }),
      "package-lock.json": json({
        lockfileVersion: 3,
        packages: { "apps/web": {}, [`node_modules/${SDK}`]: { version: "2.4.1" } },
      }),
      "apps/web/src/a.ts": "export const a: number = 1;",
      "apps/web/src/b.js": "export default () => <p />;",
      "apps/web/src/C.vue": "<template/><script setup lang='ts'>const c = 1;</script>",
      "apps/web/src/D.astro": "---\nconst d = 1;\nif (!d) return;\n---\n<p/>",
      "apps/web/src/E.svelte": '<script type="application/ld+json">{</script>',
    });
    expect(await scan(root)).toEqual({
      status: "scanned",
      coverage: [],
      directives: [],
      calls: [],
      factories: [],
      imports: [],
      literals: [],
      environment: [],
      declared: [],
      directories: [],
      projectConfig: { status: "not-provided", files: [], coverage: [] },
      skipReason: expect.any(Function) as unknown,
      code: {
        units: [
          {
            path: "apps/web",
            name: "web",
            sdk_packages: [{ name: SDK, range: "^2.0.0", locked: "2.4.1" }],
          },
          { path: ".", name: "mono", sdk_packages: [] },
        ],
        files: { parsed: 5, skipped: 0, failed: 0 },
        ignored: [
          { source: "default", skipped: 0 },
          { source: "gitignore", skipped: 0 },
          { source: "config", skipped: 0 },
        ],
        links_skipped: 0,
      },
    });
  });

  test("counts what each ignore source skips", async () => {
    const root = tree({
      "node_modules/x/index.js": "(",
      ".gitignore": "local.js\n",
      "local.js": "(",
      "generated/g.js": "(",
      "a.js": "a();",
    });
    const result = await scan(root, ["generated/"]);
    expect(result.status).toBe("scanned");
    expect(result.code?.ignored.map((entry) => entry.skipped)).toEqual([1, 1, 1]);
    expect(result.code?.files).toEqual({ parsed: 1, skipped: 0, failed: 0 });
  });

  test("names each file it could not read or parse, with the position", async () => {
    const root = tree({
      "broken.ts": "const ok = 1;\nconst secretValue = ;",
      "large.js": "a".repeat(MAX_FILE_BYTES + 1),
      "open.vue": "<script>ok()</script>\n<script>never",
      "coffee.svelte": '<script lang="coffee">x</script>',
      "block.astro": "<p/>\n<script>const = 1;</script>",
    });
    const result = await scan(root);
    expect(result.status).toBe("incomplete");
    expect(result.code?.files).toEqual({ parsed: 0, skipped: 1, failed: 4 });
    expect(details(result)).toEqual([
      `limit-exceeded over ${MAX_FILE_BYTES} bytes: large.js`,
      "parse-failed syntax error: block.astro:2:15",
      "parse-failed syntax error: broken.ts:2:21",
      "unsupported-language a script block in another language is not read: coffee.svelte:1:1",
      "parse-failed not read past a tag, comment or block that never closes: open.vue:2:1",
    ]);
    expect(json(result)).not.toContain("secretValue");
    expect(json(result)).not.toContain(root);
  });

  test("names the manifests and lockfiles it could not read", async () => {
    const root = tree({
      "a/package.json": "{ secretValue",
      "b/package.json": json({ dependencies: { [SDK]: "2" } }),
      "b/bun.lockb": "",
      "pnpm-workspace.yaml": "packages: [",
    });
    const result = await scan(root);
    expect(result.status).toBe("incomplete");
    expect(details(result)).toEqual([
      "parse-failed not read, it is not valid JSON: a/package.json",
      "parse-failed not read, it is not YAML that can be read: pnpm-workspace.yaml",
      "parse-failed not read, its format is not supported: b/bun.lockb",
    ]);
    expect(json(result)).not.toContain("secretValue");
  });

  test("an unsupported workspace pattern is a gap only when it may cost a version", async () => {
    const manifest = (dependencies: object) => json({ workspaces: ["apps/{a,b}"], dependencies });
    expect((await scan(tree({ "package.json": manifest({}) }))).status).toBe("scanned");
    const unsettled = await scan(tree({ "package.json": manifest({ [SDK]: "2" }) }));
    expect(details(unsettled)).toEqual(["partial a workspace pattern is not supported"]);
  });

  test("an SDK in another language is a gap, and a manifest without one is not", async () => {
    const root = tree({
      "api/requirements.txt": "flask\nsupabase==2.0\n",
      "other/requirements.txt": "flask\n",
    });
    const result = await scan(root);
    expect(details(result)).toEqual([
      "unsupported-language a Python SDK is declared and Python code is not read: api/requirements.txt",
    ]);
    expect(result.status).toBe("incomplete");
  });

  test("finds nothing in an empty directory or one with no file of interest", async () => {
    const nothing = {
      status: "not-provided",
      code: null,
      coverage: [],
      directives: [],
      calls: [],
      factories: [],
      imports: [],
      literals: [],
      environment: [],
      declared: [],
      directories: [],
      projectConfig: { status: "not-provided", files: [], coverage: [] },
      skipReason: expect.any(Function) as unknown,
    };
    expect(await scan(tree())).toEqual(nothing);
    expect(await scan(tree({ "README.md": "x" }))).toEqual(nothing);
  });

  test.each([
    ["default", { "node_modules/a.js": "(" }, []],
    ["gitignore", { ".gitignore": "*.js\n", "a.js": "(" }, []],
    ["config", { "a.js": "(" }, ["*.js"]],
  ])("keeps the count when only the %s patterns left files out", async (by, files, ignore) => {
    const result = await scan(tree(files), ignore);
    expect(result.status).toBe("scanned");
    expect(result.code?.ignored).toContainEqual({ source: by, skipped: 1 });
  });

  test.skipIf(WINDOWS)("keeps the count when the files were links", async () => {
    const root = tree();
    symlinkSync(join(tree({ "a.js": "(" }), "a.js"), join(root, "a.js"));
    expect(await scan(root)).toMatchObject({ status: "scanned", code: { links_skipped: 1 } });
  });

  test("stops on an abort from a timer while there is no source file to parse", async () => {
    const units = Array.from({ length: 600 }, (_, i) => [`u${i}/package.json`, "{}"] as const);
    const root = tree(Object.fromEntries(units));
    const controller = new AbortController();
    const pending = scanProject({ root, pack, ignore: [], signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 0);
    await expect(pending).rejects.toThrow("The scan was cancelled.");
  });

  test.skipIf(WINDOWS)("follows no link out of the project and opens no pipe", async () => {
    const outside = tree({ "secret.js": "(" });
    const root = tree({ "a.js": "a();" });
    symlinkSync(outside, join(root, "out-directory"));
    symlinkSync(join(outside, "secret.js"), join(root, "link.js"));
    execFileSync("mkfifo", [join(root, "pipe.js")]);
    const result = await scan(root);
    expect(result.code?.links_skipped).toBe(2);
    expect(result.code?.files.parsed).toBe(1);
    expect(details(result)).toEqual(["partial not a regular file: pipe.js"]);
  });

  test("stops on abort, before it starts and between files", async () => {
    const root = tree({ "a.js": "a();", "b.js": "b();" });
    const run = (signal: AbortSignal) => scanProject({ root, pack, ignore: [], signal });
    await expect(run(AbortSignal.abort())).rejects.toThrow("The scan was cancelled.");
    const controller = new AbortController();
    const pending = run(controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(RuntimeError);
  });

  test("ends on a caller's check, wherever in the scan it throws", async () => {
    const root = tree({
      ".gitignore": "x",
      "package.json": json({ dependencies: { [SDK]: "2" } }),
      "a.ts": `import { createClient } from "${SDK}";\ncreateClient(u, k).from("a");`,
    });
    const stop = new Error("stop");
    let asked = 0;
    let last = Infinity;
    const run = () =>
      scanProject({
        root,
        pack,
        ignore: [],
        check: () => {
          if (++asked === last) throw stop;
        },
      });
    await run();
    const total = asked;
    expect(total).toBeGreaterThan(5);
    for (last = 1; last <= total; last++) {
      asked = 0;
      await expect(run(), String(last)).rejects.toBe(stop);
    }
  });

  test("an ignored extended configuration reads as a missing one", async () => {
    const config = (base: string) => json({ extends: base });
    const built = json({ compilerOptions: { paths: { "~/*": ["./*"] } } });
    for (const [directory, more, ignore] of [
      [".nuxt", {}, []],
      ["generated", { ".gitignore": "generated/" }, []],
      ["generated", {}, ["generated/"]],
    ] as const) {
      const files = { ...more, "tsconfig.json": config(`./${directory}/tsconfig.json`) };
      const without = await scan(tree(files), [...ignore]);
      const present = tree({ ...files, [`${directory}/tsconfig.json`]: built });
      expect((await scan(present, [...ignore])).coverage).toEqual(without.coverage);
      expect(without.coverage).toEqual([]);
    }
  });

  test.skipIf(WINDOWS)("an extended configuration that is a link is a gap", async () => {
    const root = tree({ "tsconfig.json": json({ extends: "./base.json" }) });
    symlinkSync(join(tree({ "base.json": "{}" }), "base.json"), join(root, "base.json"));
    expect((await scan(root)).coverage).toEqual([
      expect.objectContaining({
        query: "code-tracking",
        status: "partial",
        detail: "an extended configuration that is not a plain file is not read: base.json",
      }),
    ]);
  });

  test("a root that cannot be read is a runtime error with a fixed message", async () => {
    const missing = join(tree(), "absent");
    await expect(scan(missing)).rejects.toThrow(RuntimeError);
    await expect(scan(missing)).rejects.toThrow(/^The project directory cannot be read\./);
  });
});

// How each language's manifests write a dependency on the platform's SDK.
const DECLARATIONS: [string, string, string][] = [
  ["Python", "pyproject.toml", '[project]\ndependencies = ["\\u0073upabase>=2"]'],
  ["Python", "pyproject.toml", '[project]\ndependencies = ["\\U00000073upabase>=2"]'],
  ["Python", "pyproject.toml", '[project]\ndependencies = ["\\x73upabase>=2"]'],
  ["Python", "requirements.txt", "supabase[async]>=2 ; python_version >= '3.9'"],
  ["Python", "Pipfile", '[packages]\nsupabase = "*"'],
  ["Python", "pyproject.toml", '[project]\ndependencies = [\n  "supabase>=2",\n]'],
  ["Python", "pyproject.toml", 'project.dependencies = ["supabase>=2"]'],
  ["Python", "pyproject.toml", 'project = { name = "x", dependencies = ["supabase>=2"] }'],
  ["Python", "pyproject.toml", '[project]\noptional-dependencies = { db = ["supabase"] }'],
  ["Python", "pyproject.toml", '[dependency-groups]\ndev = ["supabase"]'],
  ["Python", "pyproject.toml", '[tool.uv]\ndev-dependencies = ["supabase>=2"]'],
  ["Python", "pyproject.toml", '[tool.poetry]\ndependencies = { python = "^3", supabase = "^2" }'],
  ["Python", "pyproject.toml", 'tool.poetry.dependencies.supabase = "^2"'],
  ["Python", "pyproject.toml", '[tool.poetry.dependencies]\nsupabase = { version = "^2" }'],
  ["Dart", "pubspec.yaml", "dependencies:\n  supabase_flutter: ^2.0.0\n"],
  ["Swift", "Package.swift", '.package(url: "https://github.com/supabase/supabase-swift.git")'],
  ["Kotlin", "build.gradle.kts", 'implementation("io.github.jan-tennert.supabase:auth-kt:3")'],
  ["Kotlin", "build.gradle", "implementation group: 'io.github.jan-tennert.supabase', name: 'a'"],
  [
    "Kotlin",
    "build.gradle",
    'implementation(\n  group = "io.github.jan-tennert.supabase",\n  name = "auth-kt",\n)',
  ],
  ["Kotlin", "libs.versions.toml", 'a = { group = "io.github.jan-tennert.supabase", name = "a" }'],
  ["C#", "app.csproj", '<PackageReference Include="Supabase" Version="1" />'],
];

// Forms no reader takes: each must still be told apart from a manifest without the SDK.
const UNREAD: [string, string, string][] = [
  ["Python", "requirements.txt", "git+https://example.invalid/supabase"],
  ["Python", "pyproject.toml", '[build-system]\nrequires = ["supabase"]'],
  ["Python", "requirements.txt", "# we left Supabase."],
  ["Swift", "Package.swift", 'let repo = "git@github.com:supabase/supabase-swift.git"'],
  ["Kotlin", "build.gradle", 'def g = "io.github.jan-tennert.supabase"'],
  ["C#", "app.csproj", '<PackageVersion Include="Supabase" Version="1" />'],
  ["Python", "requirements.txt", "https://x.invalid/supabase-2.3.0-py3-none-any.whl"],
  ["Python", "requirements.txt", "./vendor/supabase-2.3.0.tar.gz"],
  ["C#", "app.csproj", '<PackageReference Include="&#83;upabase" Version="1"/>'],
  ["C#", "app.csproj", '<PackageReference Include="&#x53;upabase" Version="1"/>'],
  ["C#", "app.csproj", "<HintPath>..\\packages\\Supabase.1.0.0\\lib\\x.dll</HintPath>"],
  ["Swift", "Package.swift", '.package(id: "supabase.supabase-swift", from: "2.0.0")'],
  ["Swift", "Package.swift", '.package(path: "../supabase-swift")'],
  ["Python", "requirements.txt", "git+https://example.invalid/acme/supabase.git@v2"],
  ["Swift", "Package.swift", '.package(path: "supabase-swift")'],
  ["Python", "requirements.txt", "./vendor/supabase-v2.0.zip"],
  ["Python", "requirements.txt", "./vendor/supabase-2.0.0rc1.tar.gz"],
  ["Swift", "Package.swift", '.package(path: "../supabase-swift-2.0.0")'],
  ["Swift", "Package.swift", '.package(path: "Vendor/supabase-swift-v2.0")'],
  ["Swift", "Package.swift", '.binaryTarget(path: "Vendor/supabase-swift-2.0.0.zip")'],
  ["Swift", "Package.swift", '.binaryTarget(path: "Vendor/supabase-swift-v2.0.zip")'],
  ["Kotlin", "build.gradle", 'def g = "io.github.jan-tennert.\\u0073upabase"'],
  ["Kotlin", "build.gradle.kts", 'val g = "io.github.jan-tennert.\\u0073upabase"'],
];

describe("other-language manifests", () => {
  const match = (path: string, text: string) => {
    const result = matchSdkManifest(text, path, pack.other_sdks);
    return result.ok ? result.value : [];
  };

  test.each(DECLARATIONS)("%s: reads the declaration in %s (%#)", (language, path, text) => {
    const [found] = match(path, text);
    expect([found?.language, found?.read, found?.packages.length]).toEqual([language, true, 1]);
  });

  test.each(UNREAD)(
    "%s: a name %s does not declare is a gap (%#)",
    async (language, path, text) => {
      const result = await scan(tree({ [path]: text }));
      expect(details(result)).toEqual([
        `partial a ${language} SDK is named and no declaration of it was read: ${path}`,
      ]);
      expect(result.status).toBe("incomplete");
    },
  );

  test("a csproj with a comment that never closes is not read as declaring nothing", async () => {
    const text = '<!-- <PackageReference Include="Supabase" />';
    expect(details(await scan(tree({ "a.csproj": text })))).toEqual([
      "parse-failed not checked for a C# SDK: a.csproj",
    ]);
  });

  test.each(["supabase-py", "mysupabase", "supabase_auth", "x.supabase", "supabase.co"])(
    "%s is not the package's name",
    (word) => {
      expect(match("requirements.txt", `# ${word}`)[0]?.mentioned).toBeUndefined();
    },
  );

  test.each([
    ["Package.swift", '.package(path: "supabase-swift-extras")'],
    ["Package.swift", '.package(path: "my-supabase-swift")'],
    ["requirements.txt", "./vendor/supabase-vendored.zip"],
    ["Package.swift", '.package(path: "../my-supabase-swift-2.0")'],
    ["requirements.txt", "supabase-v2ray"],
    ["requirements.txt", "supabase-2fa"],
    ["requirements.txt", "supabase-3d-viewer"],
    ["app.csproj", '<PackageReference Include="Supabase.2Factor"/>'],
  ])("%s with %s is silent", async (path, text) => {
    expect((await scan(tree({ [path]: text }))).coverage).toEqual([]);
  });

  test("deeply nested inline tables end", () => {
    const text = `a = ${"{ a = ".repeat(20_000)}1${" }".repeat(20_000)}`;
    expect(match("pyproject.toml", text)[0]?.packages).toEqual([]);
  });
});

describe("manifests that name the SDK without a dependency that is read", () => {
  test.each([
    { dependencies: { sb: `https://x.invalid/${SDK}/-/supabase-js-2.0.0.tgz` } },
    { dependencies: { sb: `jsr:${SDK}@2` } },
    { dependencies: { [SDK]: { version: "2" } } },
    { dependencies: [SDK] },
    { overrides: { [SDK]: "2" } },
    { resolutions: { [`**/${SDK}`]: "2" } },
    { bundledDependencies: [SDK] },
    { bundleDependencies: [SDK] },
    { pnpm: { overrides: { [`x>${SDK}`]: "2" } } },
  ])("a package.json with %j is a gap", async (manifest) => {
    const result = await scan(tree({ "package.json": JSON.stringify(manifest) }));
    expect(details(result)).toEqual([
      "partial a platform SDK is named where no dependency on it is read: package.json",
    ]);
  });

  test.each([
    { name: SDK },
    { description: `wraps ${SDK}`, keywords: [SDK], scripts: { a: `echo ${SDK}` } },
    { repository: `https://github.com/x/${SDK}`, homepage: SDK },
    { dependencies: { [`${SDK}-like`]: "1" } },
  ])("a package.json with %j is not", async (manifest) => {
    const result = await scan(tree({ "package.json": JSON.stringify(manifest) }));
    expect(result.coverage).toEqual([]);
  });

  const utf16 = (text: string): Buffer => Buffer.from(`\uFEFF${text}`, "utf16le");
  test.each([
    ["requirements.txt", utf16("supabase==2")],
    ["requirements.txt", utf16("supabase==2").swap16()],
    ["requirements.txt", utf16("")],
    ["requirements.txt", "supa\0base"],
    ["app.csproj", utf16('<PackageReference Include="Supabase"/>')],
  ])("%s that is not UTF-8 text is not checked (%#)", async (path, content) => {
    const result = await scan(tree({ [path]: content }));
    expect(details(result)[0]).toMatch(/^parse-failed not checked for a /);
  });

  test("a package.json that is not UTF-8 text is not read", async () => {
    const result = await scan(tree({ "package.json": "{}\0" }));
    expect(details(result)).toEqual(["parse-failed not read, it is not UTF-8 text: package.json"]);
  });
});

describe("TOML paths", () => {
  const python = (text: string) => {
    const result = matchSdkManifest(text, "pyproject.toml", pack.other_sdks);
    return result.ok ? result.value[0] : undefined;
  };
  const path = (segments: number): string => Array<string>(segments).fill("a").join(".");

  test.each([
    [`[${path(33)}]`],
    [`${path(33)} = 1`],
    [`[${path(20)}]\n${path(13)} = 1`],
    [`[${path(30)}]\nb = { c = { d = 1 } }`],
  ])("over the cap, the file is not checked (%#)", (text) => {
    expect(python(text)?.read).toBe(false);
  });

  test("at the cap, it is read", () => {
    expect(python(`[${path(31)}]\nb = 1`)?.read).toBe(true);
  });

  test.each([
    `[${"a".repeat(500_000)}]\n${"a=1\n".repeat(100_000)}`,
    `${"a".repeat(500_000)} = {${"a=1,".repeat(100_000)}a=1}`,
  ])("a long path costs its length once, not once for each key (%#)", (text) => {
    const start = performance.now();
    python(text);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("mentions in the files of a workspace", () => {
  const AUTH = "@supabase/auth-js";
  const gap = (path: string): string =>
    `partial a platform SDK is named where no dependency on it is read: ${path}`;
  const catalog = (value: string): string => `catalog:\n  ${value}\n`;
  const child = (dependencies: Record<string, string>): string => json({ dependencies });

  test.each<[string, Record<string, string>, string]>([
    [
      "a catalog that aliases it",
      {
        "package.json": child({ sb: "catalog:" }),
        "pnpm-workspace.yaml": catalog(`sb: "npm:${SDK}@^2"`),
      },
      "pnpm-workspace.yaml",
    ],
    [
      "a catalog that pins it, with no dependency",
      { "package.json": "{}", "pnpm-workspace.yaml": catalog(`'${SDK}': ^2.0.0`) },
      "pnpm-workspace.yaml",
    ],
    [
      "named catalogs that pin it",
      { "pnpm-workspace.yaml": `catalogs:\n  a:\n    '${SDK}': ^2\n` },
      "pnpm-workspace.yaml",
    ],
    [
      "an override that pins it",
      { "pnpm-workspace.yaml": `overrides:\n  'x>${SDK}': ^2\n` },
      "pnpm-workspace.yaml",
    ],
    [
      "a pin of one package and a dependency on another",
      { "package.json": json({ overrides: { [SDK]: "2" }, dependencies: { [AUTH]: "2" } }) },
      "package.json",
    ],
    [
      "an alias while another unit depends on it",
      {
        "a/package.json": child({ [SDK]: "^2" }),
        "pnpm-workspace.yaml": catalog(`sb: "npm:${SDK}@^2"`),
      },
      "pnpm-workspace.yaml",
    ],
    [
      "an alias beside the dependency in one file",
      { "package.json": json({ dependencies: { [SDK]: "2" }, overrides: { sb: `npm:${SDK}` } }) },
      "package.json",
    ],
    [
      "an override that refers to it, with no dependency",
      { "package.json": json({ overrides: { x: `$${SDK}` } }) },
      "package.json",
    ],
    [
      "an override that installs it under another name",
      { "package.json": json({ dependencies: { [SDK]: "2" }, overrides: { x: `npm:${SDK}@2` } }) },
      "package.json",
    ],
  ])("%s is a gap", async (_, files, path) => {
    const result = await scan(tree(files));
    expect(details(result)).toEqual([gap(path)]);
    expect(result.status).toBe("incomplete");
  });

  test.each<[string, Record<string, string>]>([
    [
      "a pnpm catalog",
      {
        "a/package.json": child({ [SDK]: "catalog:" }),
        "pnpm-workspace.yaml": `packages: [a]\n${catalog(`'${SDK}': ^2.0.0`)}`,
      },
    ],
    [
      "a catalog of the root's workspaces",
      {
        "package.json": json({ workspaces: { packages: ["a"], catalog: { [SDK]: "^2" } } }),
        "a/package.json": child({ [SDK]: "catalog:" }),
      },
    ],
    [
      "an override of the root",
      {
        "package.json": json({ workspaces: ["a"], overrides: { [SDK]: "2.1.0" } }),
        "a/package.json": child({ [SDK]: "^2" }),
      },
    ],
    [
      "an override that refers to the dependency",
      { "package.json": json({ dependencies: { [SDK]: "2" }, overrides: { x: `$${SDK}` } }) },
    ],
    ["an npm alias in dependencies", { "package.json": child({ sb: `npm:${SDK}@^2` }) }],
  ])("%s with the dependency read is no gap", async (_, files) => {
    const result = await scan(tree(files));
    expect(result.coverage).toEqual([]);
    expect(result.code?.units.flatMap((unit) => unit.sdk_packages)).toHaveLength(1);
  });

  test.each<[string, unknown]>([
    ["packageExtensions", { x: { peerDependencies: { [SDK]: "2" } } }],
    ["patchedDependencies", { [`${SDK}@2.0.0`]: "patches/sdk.patch" }],
    ["configDependencies", { [SDK]: "2.0.0" }],
    ["peerDependencyRules", { ignoreMissing: [SDK] }],
    ["onlyBuiltDependencies", [SDK]],
    ["overrides", { [SDK]: "2" }],
  ])("%s in either file is searched", async (setting, value) => {
    const workspace = await scan(tree({ "pnpm-workspace.yaml": json({ [setting]: value }) }));
    expect(details(workspace)).toEqual([gap("pnpm-workspace.yaml")]);
    const manifest = await scan(tree({ "package.json": json({ pnpm: { [setting]: value } }) }));
    expect(details(manifest)).toEqual([gap("package.json")]);
  });

  test("a pnpm-workspace.yaml that is not UTF-8 text is not read", async () => {
    const result = await scan(tree({ "pnpm-workspace.yaml": "a: 1\0" }));
    expect(details(result)).toEqual([
      "parse-failed not read, it is not UTF-8 text: pnpm-workspace.yaml",
    ]);
  });
});

describe("declarations of one name that merge", () => {
  const made = {
    class: "export class Bus { db = createClient(url, key); }",
    function: "export function Bus() { return createClient(url, key); }",
    interface: "export interface Bus { on(name: string): void }",
    namespace: "export namespace Bus { export const v = 1; }",
    enum: "export enum Bus { A }",
  };
  const uses = {
    class: 'new Bus().db.from("u").select();\ndeclare const x: Bus;\nx.db.from("v").select();',
    function: 'Bus().from("u").select();',
  };
  const names = Object.keys(made) as (keyof typeof made)[];
  const pairs = names.flatMap((a) => names.filter((b) => b !== a).map((b) => [a, b] as const));

  test.each(pairs)("%s, then %s", async (a, b) => {
    const value = [a, b].find((name) => name === "class" || name === "function");
    const use = value === "class" || value === "function" ? uses[value] : "";
    const source = [
      `import { createClient } from "${SDK}";`,
      made[a],
      made[b],
      use,
      'createClient(url, key).from("q").select();',
    ].join("\n");
    const result = await scan(tree({ "a.ts": source }));
    expect(result.coverage).toEqual([]);
    const expected = { class: ["q", "u", "v"], function: ["q", "u"], none: ["q"] };
    const wanted = value === "class" || value === "function" ? value : "none";
    expect(result.calls.map((call) => call.targetName).sort()).toEqual(expected[wanted]);
  });

  test("what a class gains from an interface is not seen through `new` or `this`", async () => {
    const source = [
      `import { createClient, type SupabaseClient } from "${SDK}";`,
      'class Repo { run(){ return this.db.from("this").select(); } }',
      "interface Repo { db: SupabaseClient }",
      'function f(r: Repo) { r.db.from("type").select(); }',
      'new Repo().db.from("new").select();',
    ].join("\n");
    const result = await scan(tree({ "a.ts": source }));
    expect(result.coverage).toEqual([]);
    expect(result.calls.map((call) => call.targetName)).toEqual(["type"]);
  });

  test("an interface as the body of an `if` adds nothing to an outer class", async () => {
    const source = "export class Bus {}\nif (x) interface Bus { a: 1 }";
    expect((await scan(tree({ "a.ts": source }))).coverage).toEqual([]);
  });
});

// The limits that the release notes state. A form that becomes visible is taken out of both.
describe("forms that are not seen", () => {
  test.each([
    ["package.json", json({ dependencies: { sb: "github:supabase/supabase-js" } })],
    ["package.json", json({ dependencies: { sb: "https://x.invalid/%40supabase%2Fsupabase-js" } })],
    ["package.json", json({ dependencies: { sb: "npm:@jsr/supabase__supabase-js@2" } })],
    [
      "pubspec.yaml",
      "dependencies:\n  sb:\n    git: https://github.com/supabase/supabase-flutter\n",
    ],
    ["requirements.txt", "git+https://example.invalid/acme/supabase-py@v2"],
    ["build.gradle.kts", 'implementation("$g.supabase:postgrest-kt:3")'],
    ["build.gradle", "implementation 'io.github.jan-tennert.supabase.postgrest:x:1'"],
    ["setup.py", 'install_requires=["supabase"]'],
    ["Requirements.txt", "supabase"],
    ["app.CSPROJ", '<PackageReference Include="Supabase"/>'],
  ])("%s: %s", async (path, text) => {
    expect((await scan(tree({ [path]: text }))).coverage).toEqual([]);
  });

  test.skipIf(WINDOWS)("a manifest that is a symbolic link", async () => {
    const root = tree();
    const outside = join(tree({ "p.json": json({ dependencies: { [SDK]: "2" } }) }), "p.json");
    symlinkSync(outside, join(root, "package.json"));
    expect((await scan(root)).coverage).toEqual([]);
  });
});

describe("lockfiles over the limit of other files", () => {
  const COUNT = 70_000;
  const each = (line: (i: number) => string, between = ""): string =>
    Array.from({ length: COUNT }, (_, i) => line(i)).join(between);
  const integrity = "x".repeat(60);
  // Each is over 2 MiB and holds more than 200,000 entries.
  const LOCKFILES: [string, () => string][] = [
    [
      "package-lock.json",
      () =>
        `{"lockfileVersion":3,"packages":{"":{},"node_modules/${SDK}":{"version":"2.4.1"},${each(
          (i) => `"node_modules/p${i}":{"version":"1.0.0","integrity":"${integrity}","dev":true}`,
          ",",
        )}}}`,
    ],
    [
      "yarn.lock",
      () =>
        `__metadata:\n  version: 8\n"${SDK}@npm:^2":\n  version: 2.4.1\n${each(
          (i) => `"p${i}@npm:^1":\n  version: 1.0.0\n  checksum: ${integrity}\n`,
        )}`,
    ],
    [
      "pnpm-lock.yaml",
      () =>
        `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '${SDK}':\n` +
        `        version: 2.4.1\npackages:\n${each(
          (i) => `  p${i}@1.0.0:\n    resolution: {integrity: ${integrity}}\n    dev: true\n`,
        )}`,
    ],
    [
      "bun.lock",
      () =>
        `{"lockfileVersion":1,"workspaces":{"":{}},"packages":{"${SDK}":["${SDK}@2.4.1"],${each(
          (i) => `"p${i}":["p${i}@1.0.0","",{},"${integrity}"]`,
          ",",
        )}}}`,
    ],
  ];
  const manifest = json({ dependencies: { [SDK]: "^2" } });
  const locked = (result: Scan) => result.code?.units[0]?.sdk_packages[0]?.locked;
  /** A small package-lock.json padded with blanks to a size. */
  const padded = (bytes: number): string =>
    json({
      lockfileVersion: 3,
      packages: { "": {}, [`node_modules/${SDK}`]: { version: "2.4.1" } },
    }).padEnd(bytes);

  test.each(LOCKFILES)(
    "reads the locked version of a large %s",
    async (name, make) => {
      const text = make();
      expect(text.length).toBeGreaterThan(MAX_FILE_BYTES);
      const result = await scan(tree({ "package.json": manifest, [name]: text }));
      expect(result.coverage).toEqual([]);
      expect(locked(result)).toBe("2.4.1");
    },
    30_000,
  );

  test("accepts a lockfile at its limit and names that limit one byte over", async () => {
    const at = tree({ "package.json": manifest, "package-lock.json": padded(MAX_LOCKFILE_BYTES) });
    const accepted = await scan(at);
    expect(accepted.coverage).toEqual([]);
    expect(locked(accepted)).toBe("2.4.1");

    const over = tree({
      "package.json": manifest,
      "package-lock.json": padded(MAX_LOCKFILE_BYTES + 1),
    });
    expect(details(await scan(over))).toEqual([
      `limit-exceeded over ${MAX_LOCKFILE_BYTES} bytes: package-lock.json`,
    ]);
  }, 30_000);

  test("gives a nested lockfile the limit of lockfiles", async () => {
    const root = tree({
      "apps/web/package.json": manifest,
      "apps/web/package-lock.json": padded(MAX_FILE_BYTES + 1),
    });
    const result = await scan(root);
    expect(result.coverage).toEqual([]);
    expect(locked(result)).toBe("2.4.1");
  });

  test("keeps the limit of every other file, a look-alike's included", async () => {
    const large = " ".repeat(MAX_FILE_BYTES + 1);
    const root = tree({
      "package.json": manifest + large,
      "src/clock.ts": large,
      // Read as the file that the configuration extends.
      "tsconfig.json": json({ extends: "./my-package-lock.json" }),
      "my-package-lock.json": large,
    });
    const result = await scan(root);
    expect(details(result)).toEqual([
      `limit-exceeded over ${MAX_FILE_BYTES} bytes: package.json`,
      `limit-exceeded over ${MAX_FILE_BYTES} bytes: src/clock.ts`,
      `limit-exceeded over ${MAX_FILE_BYTES} bytes: my-package-lock.json`,
    ]);
  });

  // Units of the root's lockfile stand between those with their own.
  test("reads a lockfile once for all its units", async () => {
    const own = `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '${SDK}':\n        version: 2.4.1\n`;
    const files: Record<string, string> = {
      "package.json": json({ workspaces: ["*"] }),
      // A version that is not supported, so that every read of it would be a gap.
      "pnpm-lock.yaml": "lockfileVersion: '1.0'\n",
    };
    for (const name of ["a", "b", "c", "d", "e"]) files[`${name}/package.json`] = manifest;
    for (const name of ["b", "d"]) files[`${name}/pnpm-lock.yaml`] = own;
    const result = await scan(tree(files));
    expect(details(result)).toEqual([
      "parse-failed not read, its lockfile version is not supported: pnpm-lock.yaml",
    ]);
    const versions = result.code?.units.map((unit) => unit.sdk_packages[0]?.locked ?? null);
    expect(versions?.filter((version) => version === "2.4.1")).toHaveLength(2);
  });

  // In a child process with a small heap, which every parsed lockfile held at once would exceed. Units
  // of the root's lockfile stand between those with their own.
  test("holds one parsed lockfile at a time", () => {
    const blocks = Array.from({ length: 30_000 }, (_, i) => `  p${i}:\n`).join("");
    const lock = (importers: string): string =>
      `lockfileVersion: '9.0'\nimporters:\n${importers}packages:\n${blocks}`;
    const importer = (key: string): string =>
      `  ${key}:\n    dependencies:\n      '${SDK}':\n        version: 2.4.1\n`;
    const names = Array.from({ length: 24 }, (_, i) => `p${String(i).padStart(2, "0")}`);
    const files: Record<string, string> = {
      "package.json": json({ workspaces: ["*"] }),
      "pnpm-lock.yaml": lock(names.map((name) => importer(`${name}x`)).join("")),
    };
    for (const name of names) {
      files[`${name}/package.json`] = manifest;
      files[`${name}/pnpm-lock.yaml`] = lock(importer("."));
      files[`${name}x/package.json`] = manifest;
    }
    const module = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
    const script = `
      const { scanProject } = await import(${module("../../src/codescan/scan.ts")});
      const { loadCodePack } = await import(${module("../../src/engine/pack.ts")});
      const pack = loadCodePack().code;
      const result = await scanProject({ root: ${JSON.stringify(tree(files))}, pack, ignore: [] });
      const locked = result.code.units.map((unit) => unit.sdk_packages[0]?.locked);
      console.log(JSON.stringify([result.coverage, locked.filter((one) => one === "2.4.1").length]));`;
    const args = ["--max-old-space-size=96", "--input-type=module", "-e", script];
    const output = execFileSync(process.execPath, args, {
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "" },
      // A failure then shows what the child wrote.
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 50_000,
    });
    expect(JSON.parse(output)).toEqual([[], 2 * names.length]);
  }, 60_000);
});

describe("why a file is not read", () => {
  const reasons = async (files: Record<string, string | Buffer>, paths: string[]) => {
    const result = await scan(tree(files));
    return Object.fromEntries(paths.map((path) => [path, result.skipReason(path)]));
  };

  test("by the file: ignored by default, not parsed, or cut short", async () => {
    const files = {
      "node_modules/x/a.ts": "a();",
      "dist.txt": "",
      "broken.ts": "const (",
      "open.vue": "<script>",
      "package.json": "{",
      ".env": 'A="x\nB=1\n',
      "fine.ts": "a();",
    };
    expect(await reasons(files, Object.keys(files))).toEqual({
      "node_modules/x/a.ts": "default-ignore",
      "dist.txt": null,
      "broken.ts": "parse-failed",
      "open.vue": "parse-failed",
      "package.json": "parse-failed",
      ".env": "parse-failed",
      "fine.ts": null,
    });
  });

  test("each form of the configuration that was found and not read", async () => {
    const both = { "supabase/config.json": "{}", "supabase/config.jsonc": "{}" };
    expect(await reasons(both, Object.keys(both))).toEqual({
      "supabase/config.json": "not-read",
      "supabase/config.jsonc": "not-read",
    });
    const large = `#${"x".repeat(MAX_FILE_BYTES - 1)}`;
    const many = MAX_CONFIG_TOTAL_BYTES / MAX_FILE_BYTES + 1;
    const files = Object.fromEntries(
      Array.from({ length: many }, (_, i) => [`${10 + i}/supabase/config.toml`, large]),
    );
    const last = `${9 + many}/supabase/config.toml`;
    expect(await reasons(files, ["10/supabase/config.toml", last])).toEqual({
      "10/supabase/config.toml": null,
      [last]: "not-read",
    });
    for (const text of [Buffer.from('a = "\xff"', "latin1"), "["]) {
      const one = { "supabase/config.toml": text };
      expect(await reasons(one, Object.keys(one))).toEqual({
        "supabase/config.toml": "parse-failed",
      });
    }
  });
});

test("an ignored form of the configuration does not stand before another", async () => {
  const root = tree({
    ".gitignore": "config.json\n",
    "supabase/config.json": "{}",
    "supabase/config.toml": "[api]\n",
  });
  const result = await scan(root);
  expect(result.projectConfig.files.map(({ file }) => file)).toEqual(["supabase/config.toml"]);
  expect(result.skipReason("supabase/config.toml")).toBeNull();
});
