import { describe, expect, test } from "vitest";
import {
  groupUnits,
  matchSdkManifest,
  MAX_WORKSPACE_PATTERNS,
  parsePackageJson,
  parsePnpmWorkspace,
  type PackageManifest,
  type SdkLanguage,
} from "../../src/codescan/manifests.ts";
import { MAX_FILE_BYTES } from "../../src/codescan/walk.ts";
import { FULL_SIZE_LIMIT_MS, fuzzed, timed } from "./fuzzing.ts";

const SDK = ["@acme/sdk", "acme-client"];

function read(document: unknown): PackageManifest {
  const result = parsePackageJson(JSON.stringify(document), "package.json", SDK);
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

describe("parsePackageJson", () => {
  test("keeps the listed packages with their field and range", () => {
    const manifest = read({
      name: "@org/web",
      dependencies: { "@acme/sdk": "^2.1.0", other: "1.0.0" },
      devDependencies: { "acme-client": "~1" },
      peerDependencies: { "@acme/sdk": ">=2 <4 || *" },
      optionalDependencies: { "acme-client": "latest" },
    });
    expect(manifest.name).toBe("@org/web");
    expect(manifest.dependencies.map((d) => [d.field, d.name, d.range, d.source])).toEqual([
      ["dependencies", "@acme/sdk", "^2.1.0", "registry"],
      ["devDependencies", "acme-client", "~1", "registry"],
      ["peerDependencies", "@acme/sdk", ">=2 <4 || *", "registry"],
      ["optionalDependencies", "acme-client", "latest", "registry"],
    ]);
  });

  test("reads an npm alias as the package it installs", () => {
    const { dependencies } = read({
      dependencies: {
        db: "npm:@acme/sdk@^2",
        "acme-client": "npm:something-else@1.0.0",
        "@acme/sdk": "npm:^3.0.0",
      },
    });
    expect(dependencies).toEqual([
      { name: "@acme/sdk", declaredAs: "db", field: "dependencies", source: "alias", range: "^2" },
      expect.objectContaining({ name: "@acme/sdk", declaredAs: "@acme/sdk", range: "^3.0.0" }),
    ]);
  });

  test.each([
    ["workspace:*", "workspace", "*"],
    ["workspace:^", "workspace", "^"],
    ["file:../sdk", "file", null],
    ["link:./sdk", "file", null],
    ["../sdk", "file", null],
    ["git+https://token@host.invalid/a/b.git", "git", null],
    ["github:a/b", "git", null],
    ["a/b#main", "git", null],
    ["https://token@host.invalid/sdk.tgz", "url", null],
    ["catalog:", "other", null],
  ])("the range %s is kept only as its kind", (value, source, range) => {
    const [dependency] = read({ dependencies: { "@acme/sdk": value } }).dependencies;
    expect(dependency).toMatchObject({ source, range });
  });

  test("reads both workspace forms", () => {
    expect(read({ workspaces: ["apps/*", 3] }).workspaces).toEqual(["apps/*"]);
    expect(read({ workspaces: { packages: ["a"] } }).workspaces).toEqual(["a"]);
    expect(read({}).workspaces).toBeNull();
  });

  test("prototype names are ordinary data", () => {
    const text = `{"name":"__proto__","dependencies":{"__proto__":"1.0.0","constructor":"2.0.0"}}`;
    const result = parsePackageJson(text, "a/package.json", ["__proto__", "constructor"]);
    expect(result.ok && result.value.dependencies.map((d) => d.name)).toEqual([
      "__proto__",
      "constructor",
    ]);
    expect(read({ dependencies: null }).dependencies).toEqual([]);
  });

  test.each([
    ["{", "it is not valid JSON"],
    ['{"a":1,}', "it is not valid JSON"],
    ["// c\n{}", "it is not valid JSON"],
    ["[]", "it is not an object"],
    ["[".repeat(100_000), "it nests deeper than 64 levels"],
    [`[${"1,".repeat(300_000)}1]`, "it has too many entries"],
    [" ".repeat(MAX_FILE_BYTES + 1), "the file is over 2 MiB"],
  ])("refuses malformed input (%#)", (text, reason) => {
    expect(timed(() => parsePackageJson(text, "package.json", SDK))).toEqual({ ok: false, reason });
  });

  test("an override that refers to a direct dependency pins it", () => {
    const { mentions } = read({ overrides: { x: "$@acme/sdk", y: "npm:acme-client@2" } });
    expect(mentions).toEqual(
      expect.arrayContaining([
        { name: "@acme/sdk", kind: "pin" },
        { name: "acme-client", kind: "alias" },
      ]),
    );
    expect(mentions).toHaveLength(2);
  });

  test("refuses another file name", () => {
    expect(parsePackageJson("{}", "a.json", SDK).ok).toBe(false);
  });

  test("fuzz", () => {
    const pieces = ["{", "}", "[", "]", ",", ":", '"dependencies"', '"a"', '"npm:@"', "1", "null"];
    for (const text of fuzzed(1, pieces, 2000)) {
      timed(() => parsePackageJson(text, "package.json", SDK));
    }
  });
});

describe("parsePnpmWorkspace", () => {
  const parse = (text: string) => parsePnpmWorkspace(text, "pnpm-workspace.yaml", SDK);

  test("reads the patterns", () => {
    expect(parse("packages:\n  - apps/*\n  - '!apps/old'\n")).toEqual({
      ok: true,
      value: { packages: ["apps/*", "!apps/old"], mentions: [] },
    });
    const empty = { ok: true, value: { packages: [], mentions: [] } };
    expect(parse("")).toEqual(empty);
    expect(parse("catalog: {}\n")).toEqual(empty);
  });

  test("reports each mention of a listed package by kind", () => {
    const text = `
catalog:
  "@acme/sdk": "^1"
catalogs:
  old:
    client: npm:acme-client@1
overrides:
  "x>@acme/sdk": "2"
`;
    const result = parse(text);
    expect(result.ok && result.value.mentions).toEqual(
      expect.arrayContaining([
        { name: "@acme/sdk", kind: "pin" },
        { name: "acme-client", kind: "alias" },
      ]),
    );
    expect(result.ok && result.value.mentions).toHaveLength(2);
  });

  test.each(["packages: 1\n", "- a\n", "a: [", "a: &x 1\nb: *x\n", "a: 1\n".repeat(100_000)])(
    "refuses malformed input (%#)",
    (text) => {
      expect(timed(() => parse(text)).ok).toBe(false);
    },
  );

  test("fuzz", () => {
    for (const text of fuzzed(2, ["packages:", "\n", "  - ", "a", "*", "[", "{", '"'], 1000)) {
      timed(() => parse(text));
    }
  });
});

describe("groupUnits", () => {
  const manifest = (path: string, workspaces: string[] | null = null) => ({
    path,
    manifest: { name: path, dependencies: [], workspaces },
  });
  const rootsOf = (result: Awaited<ReturnType<typeof groupUnits>>) =>
    Object.fromEntries(result.units.map((unit) => [unit.directory, unit.workspaceRoot]));

  test("matches exact segments, *, ** and negation", async () => {
    const result = await groupUnits({
      manifests: [
        manifest("package.json", ["apps/*", "./libs/**/", "tools/cli", "!libs/**/old"]),
        ...["apps/web", "apps/web/nested", "libs/a/b", "libs/a/old", "tools/cli", "tools/x"].map(
          (directory) => manifest(`${directory}/package.json`),
        ),
      ],
      pnpmWorkspaces: [],
    });
    expect(rootsOf(result)).toEqual({
      "": "",
      "apps/web": "",
      "apps/web/nested": null,
      "libs/a/b": "",
      "libs/a/old": null,
      "tools/cli": "",
      "tools/x": null,
    });
    expect(result).toMatchObject({ unsupportedPatterns: 0, complete: true });
  });

  test("takes the nearest root, from a pnpm workspace file too", async () => {
    const result = await groupUnits({
      manifests: [manifest("a/b/c/package.json"), manifest("z/package.json")],
      pnpmWorkspaces: [
        { path: "pnpm-workspace.yaml", packages: ["**"] },
        { path: "a/pnpm-workspace.yaml", packages: ["b/*", "x-*", "../up"] },
      ],
    });
    expect(rootsOf(result)).toEqual({ "a/b/c": "a", z: "" });
    expect(result.unsupportedPatterns).toBe(2);
  });

  test("attaches locked versions", async () => {
    const { dependencies } = read({ dependencies: { "@acme/sdk": "^2", "acme-client": "1" } });
    const result = await groupUnits({
      manifests: [{ path: "web/package.json", manifest: { ...read({}), dependencies } }],
      pnpmWorkspaces: [],
      lockedVersions: () => new Map([["@acme/sdk", "2.3.4"]]),
    });
    expect(result.units[0]?.dependencies.map((d) => d.lockedVersion)).toEqual(["2.3.4", null]);
  });

  test("asks for the units of one lockfile in a row and keeps the units' order", async () => {
    const { dependencies } = read({ dependencies: { "@acme/sdk": "^2" } });
    const asked: string[] = [];
    const result = await groupUnits({
      manifests: ["a", "b", "c", "d"].map((directory) => ({
        path: `${directory}/package.json`,
        manifest: { ...read({}), dependencies },
      })),
      pnpmWorkspaces: [],
      lockfileOf: (directory) => (directory === "a" || directory === "c" ? "one" : "two"),
      lockedVersions: (directory) => {
        asked.push(directory);
        return new Map([["@acme/sdk", directory]]);
      },
    });
    expect(asked).toEqual(["a", "c", "b", "d"]);
    expect(result.units.map((unit) => unit.dependencies[0]?.lockedVersion)).toEqual(
      result.units.map((unit) => unit.directory),
    );
  });

  // The limits are proven by the result, so a slow machine cannot fail this test.
  test.each([
    { patterns: MAX_WORKSPACE_PATTERNS, packages: 1, complete: true },
    { patterns: MAX_WORKSPACE_PATTERNS + 1, packages: 1, complete: false },
    { patterns: MAX_WORKSPACE_PATTERNS, packages: 20, complete: false },
  ])(
    "hostile patterns stop at a limit: $patterns patterns, $packages packages",
    async ({ patterns, packages, complete }) => {
      const deep = "a/".repeat(200);
      const root = manifest(
        "package.json",
        new Array<string>(patterns).fill("**/".repeat(30) + "b"),
      );
      const members = Array.from({ length: packages }, (_, i) =>
        manifest(`${deep}${i}/package.json`),
      );
      const result = await groupUnits({ manifests: [root, ...members], pnpmWorkspaces: [] });
      expect(result.complete).toBe(complete);
    },
  );
});

describe("matchSdkManifest", () => {
  const SWIFT = "github.com/acme/acme-swift";
  const languages: SdkLanguage[] = [
    {
      language: "python",
      manifests: ["requirements*.txt", "pyproject.toml", "Pipfile"],
      packages: ["acme", "acme-auth"],
    },
    { language: "csharp", manifests: ["*.csproj"], packages: ["Acme.Sdk"] },
    { language: "dart", manifests: ["pubspec.yaml"], packages: ["acme"] },
    { language: "swift", manifests: ["Package.swift"], packages: [SWIFT] },
    {
      language: "kotlin",
      manifests: ["*.gradle.kts", "*.gradle", "libs.versions.toml", "pom.xml"],
      packages: ["io.acme:client"],
    },
  ];
  const found = (path: string, text: string): string[] => {
    const result = timed(() => matchSdkManifest(text, path, languages));
    if (!result.ok) throw new Error(result.reason);
    return result.value.flatMap((match) => match.packages);
  };

  test.each([
    ["requirements.txt", "acme>=2\n", ["acme"]],
    ["requirements-dev.txt", "  ACME [x] == 1 # pinned\r\n", ["acme"]],
    ["requirements.txt", "Acme_Auth~=1\n", ["acme-auth"]],
    ["requirements.txt", "acme-something-else\nmy-acme\n# acme\n-r acme\n", []],
    ["pyproject.toml", '[project]\nname = "acme"\ndependencies = [\n "acme>=1",\n]\n', ["acme"]],
    ["pyproject.toml", '[project]\ndependencies = ["x[a]", "acme"]\n', ["acme"]],
    ["pyproject.toml", '[project.optional-dependencies]\ndb = ["acme"]\n', ["acme"]],
    ["pyproject.toml", '[dependency-groups]\ndev = ["acme"]\n', ["acme"]],
    ["pyproject.toml", '[tool.poetry.dependencies]\nacme = "^1"\n', ["acme"]],
    ["pyproject.toml", '[tool.poetry.group.x.dependencies.acme]\nversion = "1"\n', ["acme"]],
    ["pyproject.toml", '[project]\nname = "acme"\n# acme\nkeywords = ["acme"]\n', []],
    ["pyproject.toml", '[tool.poetry.group.optional.dependencies.acme]\nversion = "1"\n', ["acme"]],
    ["pyproject.toml", '[tool.poetry.group.optional.dependencies]\nacme = "2"\n', ["acme"]],
    [
      "pyproject.toml",
      '[tool.poetry.group.my-optional-group.dependencies]\nacme = "2"\n',
      ["acme"],
    ],
    [
      "pyproject.toml",
      '[tool.poetry.group.optional-dependencies.dependencies]\nacme = "2"\n',
      ["acme"],
    ],
    // The name of an extra is no package.
    ["pyproject.toml", '[project.optional-dependencies]\nacme = ["other"]\n', []],
    [
      "pyproject.toml",
      '[tool.x]\nn = 9007199254740993\n[project]\ndependencies = ["acme"]\n',
      ["acme"],
    ],
    ["Pipfile", '[dev-packages]\n"acme" = "*"\n', ["acme"]],
    ["App.csproj", '<PackageReference Include="acme.sdk" Version="1" />', ["Acme.Sdk"]],
    ["App.csproj", "<PackageReference\n  Version='1'\n  Include='Acme.Sdk'/>", ["Acme.Sdk"]],
    ["App.csproj", '<PackageReference Include="Acme.Sdk.Extra" />', []],
    ["App.csproj", '<!-- <PackageReference Include="Acme.Sdk" /> -->', []],
    ["App.csproj", '<A B="c\\"/><PackageReference Include="Acme.Sdk"/>', ["Acme.Sdk"]],
    ["pubspec.yaml", "dependencies:\n  acme: ^1\n", ["acme"]],
    ["pubspec.yaml", "name: acme\ndependencies:\n  acme_more: 1\n", []],
    ["build.gradle.kts", 'implementation("io.acme:client:1.0")', ["io.acme:client"]],
    ["build.gradle", "implementation group: 'io.acme', name: 'client'", ["io.acme:client"]],
    ["build.gradle", "// 'io.acme:client:1'\n/* 'io.acme:client' */\n'io.acme:client-x:1'", []],
    ["libs.versions.toml", 'a = { module = "io.acme:client" }', ["io.acme:client"]],
    ["libs.versions.toml", 'a = { group = "io.acme", name = "client" }', ["io.acme:client"]],
  ])("%s declares (%#)", (path, text, expected) => {
    expect(found(path, text)).toEqual(expected);
  });

  test.each([
    "https://github.com/acme/acme-swift",
    "https://github.com/acme/acme-swift.git",
    "https://github.com/acme/acme-swift/",
    "http://GitHub.com/Acme/Acme-Swift.git/",
    "https://user:secret@github.com/acme/acme-swift.git",
    "ssh://git@github.com/acme/acme-swift.git",
    "git@github.com:acme/acme-swift.git",
    "github.com/acme/acme-swift",
  ])("Package.swift: reads %s as the repository", (url) => {
    const text = `.package(url: "${url}", from: "1.0.0")`;
    const result = matchSdkManifest(text, "Package.swift", languages);
    expect(result).toEqual({
      ok: true,
      value: [{ language: "swift", read: true, packages: [SWIFT] }],
    });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  test.each([
    '// .package(url: "https://github.com/acme/acme-swift")',
    '/* .package(url: "https://github.com/acme/acme-swift") */',
    '.package(url: "https://github.com/acme/acme-swift-extras")',
    '.package(url: "https://github.com/acme-other/acme-swift")',
    '.package(url: "https://host.invalid/github.com/acme/acme-swift")',
    '.product(name: "X", package: "acme-swift")\nlet n = "github.com/acme/acme-swift"',
  ])("Package.swift: %s declares nothing", (text) => {
    expect(found("Package.swift", text)).toEqual([]);
  });

  test("says which files it did not match or could not read", () => {
    expect(matchSdkManifest("acme", "notes.md", languages)).toEqual({ ok: true, value: [] });
    for (const [path, text] of [
      ["pom.xml", "<a/>"],
      ["pubspec.yaml", "a: ["],
      ["build.gradle", "/* open"],
    ] as const) {
      const result = matchSdkManifest(text, path, languages);
      expect(result.ok && result.value[0]?.read).toBe(false);
    }
    expect(matchSdkManifest("x".repeat(MAX_FILE_BYTES + 1), "pom.xml", languages).ok).toBe(false);
  });

  test("hostile and random input ends in time", () => {
    const files = [
      "requirements.txt",
      "pyproject.toml",
      "a.csproj",
      "pubspec.yaml",
      "Package.swift",
      "build.gradle",
    ];
    const big = [
      "a".repeat(1_000_000) + " ".repeat(500_000) + "!",
      "<a".repeat(500_000),
      '<package a="'.repeat(100_000),
      `url: "${"@/".repeat(400_000)}"`,
      `url: "${"/".repeat(900_000)}a"`,
      "[".repeat(1_000_000),
      "a-".repeat(500_000),
      '"'.repeat(1_000_000),
    ];
    const pieces = ["<", ">", '"', "'", "[", "]", "=", ".", "#", "\n", "acme", "url:", "//"];
    for (const file of files) {
      for (const text of [...big, ...fuzzed(3, pieces, 300)]) {
        timed(() => matchSdkManifest(text, file, languages));
      }
    }
  }, 30_000);
});

describe("a hostile 2 MiB Python manifest", () => {
  const SIZE = 2 * 1024 * 1024;
  const repeated = (head: string, unit: (i: number) => string, tail = ""): string => {
    const parts = [head];
    let length = head.length + tail.length;
    for (let i = 0; ; i++) {
      const next = unit(i);
      if (length + next.length > SIZE) return parts.join("") + tail;
      parts.push(next);
      length += next.length;
    }
  };
  const python: SdkLanguage = {
    language: "Python",
    manifests: ["pyproject.toml", "Pipfile"],
    packages: ["acme"],
  };

  test.each([
    ["table headers", repeated("", (i) => `[t${i}]\n`)],
    ["keys of one table", repeated("[packages]\n", (i) => `k${i}="*"\n`)],
    ["keys of an inline table", repeated("a={", (i) => `k${i}=1,`, "z=1}")],
    ["nested inline tables", repeated("a=[", () => "{b={c=[1]}},", "]")],
    ["escaped keys", repeated("", (i) => `"\\u0041${i}"=1\n`)],
    ["unclosed arrays", repeated("a=", () => "[")],
    ["one long integer", `a=${"1".repeat(SIZE - 2)}`],
  ])(
    "of %s is read in time",
    (_, text) => {
      for (const file of ["pyproject.toml", "Pipfile"]) {
        timed(() => matchSdkManifest(text, file, [python]), FULL_SIZE_LIMIT_MS);
      }
    },
    30_000,
  );
});
