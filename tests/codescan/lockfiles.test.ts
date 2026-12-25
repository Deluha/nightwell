import { describe, expect, test } from "vitest";
import { openLockfile, type LockedDependency } from "../../src/codescan/lockfiles.ts";
import { MAX_LOCKFILE_ENTRIES } from "../../src/codescan/input.ts";
import { MAX_FILE_BYTES, MAX_LOCKFILE_BYTES } from "../../src/codescan/walk.ts";
import { FULL_SIZE_LIMIT_MS, fuzzed, timed } from "./fuzzing.ts";

// The inputs follow the shapes that npm, pnpm, yarn and bun write; every name, host and hash is
// invented.
const dep = (
  declaredAs: string,
  range: string | null,
  name = declaredAs,
  source: LockedDependency["source"] = name === declaredAs ? "registry" : "alias",
): LockedDependency => ({ name, declaredAs, range, source });

/** What the scan asks of one lockfile for one unit. */
const readLockedVersions = (
  text: string,
  path: string,
  unit: string,
  wanted: readonly LockedDependency[],
) => {
  const lockfile = openLockfile(text, path);
  return lockfile.ok ? lockfile.value(unit, wanted) : lockfile;
};

const WANTED = [dep("@acme/sdk", "^4.0.0"), dep("db", "^3.0.0", "acme-odd"), dep("tool", "^6.0.0")];
const ROOT = [dep("tool", "^7.0.0")];
const WEB = { "@acme/sdk": "4.6.0", db: "3.0.1", tool: "6.0.0" };
const SECRET = "secret-token";
const TARBALL = `https://user:${SECRET}@registry.invalid/x.tgz`;

const versions = (
  text: string,
  path: string,
  unit: string,
  wanted: readonly LockedDependency[],
) => {
  const result = timed(() => readLockedVersions(text, path, unit, wanted));
  expect(JSON.stringify(result.ok ? [...result.value] : result)).not.toContain(SECRET);
  return result.ok ? Object.fromEntries(result.value) : result.reason;
};

const npm3 = (lockfileVersion: number) =>
  JSON.stringify({
    lockfileVersion,
    packages: {
      "": {},
      "apps/web": {},
      "apps/web/node_modules/tool": { version: "6.0.0", resolved: TARBALL },
      "node_modules/@acme/sdk": { version: "4.6.0", integrity: SECRET },
      "node_modules/db": { name: "acme-odd", version: "3.0.1" },
      "node_modules/tool": { version: "7.0.0" },
      "node_modules/web": { resolved: "apps/web", link: true },
    },
  });

const npm1 = JSON.stringify({
  lockfileVersion: 1,
  dependencies: {
    "@acme/sdk": { version: "4.6.0", resolved: TARBALL },
    db: { version: "npm:acme-odd@3.0.1" },
    tool: { version: "7.0.0" },
    web: { version: "file:apps/web", dependencies: { tool: { version: "6.0.0" } } },
  },
});

const pnpm9 = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      tool:
        specifier: ^7.0.0
        version: 7.0.0

  apps/web:
    dependencies:
      '@acme/sdk':
        specifier: ^4.0.0
        version: 4.6.0(react@18.3.1)
      db:
        specifier: npm:acme-odd@^3.0.0
        version: acme-odd@3.0.1
    devDependencies:
      tool:
        specifier: ^6.0.0
        version: 6.0.0

  apps/empty: {}

packages:

  '@acme/sdk@4.6.0':
    resolution: {integrity: ${SECRET}, tarball: ${TARBALL}}
    deprecated: |-
      tool: 9.9.9
`;

const pnpm6 = pnpm9
  .replace("'9.0'", "'6.0'")
  .replace("version: acme-odd@3.0.1", "version: /acme-odd@3.0.1");

const pnpm5 = `lockfileVersion: 5.4

importers:

  .:
    specifiers:
      tool: ^7.0.0
    dependencies:
      tool: 7.0.0

  apps/web:
    dependencies:
      '@acme/sdk': 4.6.0_react@18.3.1
      db: /acme-odd/3.0.1
    devDependencies:
      tool: 6.0.0
`;

const classic = `# yarn lockfile v1


"@acme/sdk@^4.0.0":
  version "4.6.0"
  resolved "${TARBALL}"
  integrity ${SECRET}

"db@npm:acme-odd@^3.0.0":
  version "3.0.1"
  dependencies:
    tool "^6.0.0"

tool@^6.0.0, tool@^6.0.1:
  version "6.0.0"

tool@^7.0.0:
  version "7.0.0"
`;

const berryEntry = (key: string, version: string, resolution: string) =>
  `"${key}":\n  version: ${version}\n  resolution: "${resolution}"\n  linkType: hard\n\n`;
const berry =
  `__metadata:\n  version: 10\n  cacheKey: 10c0\n\n` +
  berryEntry("@acme/sdk@npm:^4.0.0", "4.6.0", "@acme/sdk@npm:4.6.0") +
  berryEntry("db@npm:acme-odd@^3.0.0", "3.0.1", "acme-odd@npm:3.0.1") +
  berryEntry("tool@npm:^6.0.0, tool@npm:^6.0.1", "6.0.0", "tool@npm:6.0.0") +
  berryEntry("tool@npm:^7.0.0", "7.0.0", "tool@npm:7.0.0") +
  berryEntry("root@workspace:.", "0.0.0-use.local", "root@workspace:.") +
  berryEntry("web@workspace:apps/web", "0.0.0-use.local", "web@workspace:apps/web");

const bun = (lockfileVersion: number) => `{
  "lockfileVersion": ${lockfileVersion},
  "workspaces": {
    "": { "name": "root", },
    "apps/web": { "name": "web", },
  },
  "packages": {
    "@acme/sdk": ["@acme/sdk@4.6.0", "${TARBALL}", {}, "${SECRET}"],
    "db": ["acme-odd@3.0.1", "", {}, ""],
    "tool": ["tool@7.0.0", "", {}, ""],
    "web": ["web@workspace:apps/web"],
    "web/tool": ["tool@6.0.0", "", {}, ""],
  }
}`;

describe.each([
  ["npm 2", "package-lock.json", npm3(2)],
  ["npm 3", "package-lock.json", npm3(3)],
  ["npm 1", "package-lock.json", npm1],
  ["pnpm 9", "pnpm-lock.yaml", pnpm9],
  ["pnpm 6", "pnpm-lock.yaml", pnpm6],
  ["pnpm 5", "pnpm-lock.yaml", pnpm5],
  ["pnpm 9 with CRLF", "pnpm-lock.yaml", pnpm9.replaceAll("\n", "\r\n")],
  ["yarn classic", "yarn.lock", classic],
  ["yarn current", "yarn.lock", berry],
  ["bun 1", "bun.lock", bun(1)],
  ["bun 2", "bun.lock", bun(2)],
])("%s", (_, file, text) => {
  test("gives each unit its own versions", () => {
    expect(versions(text, `repo/${file}`, "repo/apps/web", WANTED)).toEqual(WEB);
    expect(versions(text, file, "", ROOT)).toEqual({ tool: "7.0.0" });
  });

  test("gives nothing for a package it does not hold under that name", () => {
    expect(versions(text, file, "", [dep("absent", "1"), dep("tool", "^7.0.0", "x")])).toEqual({});
  });
});

describe("openLockfile", () => {
  test("a unit without a range takes the only locked version", () => {
    const wanted = [dep("@acme/sdk", null, "@acme/sdk", "git")];
    expect(versions(classic, "yarn.lock", "", wanted)).toEqual({ "@acme/sdk": "4.6.0" });
    expect(versions(berry, "yarn.lock", "", wanted)).toEqual({ "@acme/sdk": "4.6.0" });
    expect(versions(classic, "yarn.lock", "", [dep("tool", null, "tool", "git")])).toEqual({});
  });

  test("single-package pnpm lockfiles without importers are read", () => {
    const text = "lockfileVersion: 5.4\ndependencies:\n  tool: 7.0.0\n";
    expect(versions(text, "pnpm-lock.yaml", "", ROOT)).toEqual({ tool: "7.0.0" });
  });

  test("an importer with nothing in it is read", () => {
    expect(versions(pnpm9, "pnpm-lock.yaml", "apps/empty", ROOT)).toEqual({});
  });

  test("a version that is a path or URL is never returned", () => {
    const text = `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      tool:\n        version: ${TARBALL}\n`;
    expect(versions(text, "pnpm-lock.yaml", "", ROOT)).toEqual({});
  });

  test.each([
    ["package-lock.json", '{"lockfileVersion":4}', "its lockfile version is not supported"],
    ["package-lock.json", '{"lockfileVersion":3}', "it does not have the shape of its format"],
    ["package-lock.json", "[]", "it does not have the shape of its format"],
    ["package-lock.json", "{", "it is not valid JSON"],
    ["pnpm-lock.yaml", "lockfileVersion: '10.0'\n", "its lockfile version is not supported"],
    ["pnpm-lock.yaml", "nonsense", "its lockfile version is not supported"],
    ["yarn.lock", "__metadata:\n  version: 99\n", "its lockfile version is not supported"],
    ["yarn.lock", "tool@1:\n", "its lockfile version is not supported"],
    ["bun.lock", '{"lockfileVersion":9}', "its lockfile version is not supported"],
    ["bun.lock", "/* open", "a comment is not closed"],
    ["bun.lockb", "x", "its format is not supported"],
  ])("%s: states why it was not read (%#)", (file, text, reason) => {
    expect(versions(text, file, "", ROOT)).toBe(reason);
  });

  test.each([
    ["package-lock.json", npm3(3)],
    ["package-lock.json", npm1],
    ["pnpm-lock.yaml", pnpm9],
    ["yarn.lock", berry],
    ["bun.lock", bun(1)],
  ])("%s: says when the unit is not listed (%#)", (file, text) => {
    expect(versions(text, file, "apps/other", ROOT)).toBe("it does not list the unit");
    expect(versions(text, `sub/${file}`, "apps/web", ROOT)).toBe("it does not list the unit");
  });

  test("reads a lockfile far over the YAML reader's cap, within the file limit", () => {
    const filler = "  filler@1.0.0:\n    resolution: {integrity: x}\n\n".repeat(30_000);
    const text = `${pnpm9}${filler}`;
    expect(text.length).toBeGreaterThan(1024 * 1024);
    expect(versions(text, "pnpm-lock.yaml", "", ROOT)).toEqual({ tool: "7.0.0" });
  });

  test("prototype names are ordinary data", () => {
    const wanted = [dep("__proto__", "1"), dep("constructor", "1")];
    const text = "lockfileVersion: '9.0'\nimporters:\n  __proto__:\n    x: 1\n  .: {}\n";
    for (const [file, input] of [
      ["pnpm-lock.yaml", text],
      ["package-lock.json", '{"lockfileVersion":3,"packages":{"":{}}}'],
      ["bun.lock", '{"lockfileVersion":1,"workspaces":{"":{}},"packages":{}}'],
    ] as const) {
      expect(versions(input, file, "", wanted)).toEqual({});
    }
    const classicText = "# yarn lockfile v1\n__proto__@1:\n  version 1.0.0\n";
    const result = readLockedVersions(classicText, "yarn.lock", "", wanted);
    expect(result.ok && [...result.value]).toEqual([["__proto__", "1.0.0"]]);
  });

  test.each([
    ["pnpm-lock.yaml", Array.from({ length: 2000 }, (_, i) => `${" ".repeat(i)}a:`).join("\n")],
    ["pnpm-lock.yaml", "a:\n".repeat(300_000)],
    ["yarn.lock", `__metadata:\n  version: 10\n"${"a@b, ".repeat(100_000)}":\n  version: 1.0.0\n`],
    ["package-lock.json", "[".repeat(1_000_000)],
    ["bun.lock", "{,".repeat(500_000)],
    ["yarn.lock", "a".repeat(MAX_FILE_BYTES + 1)],
  ])("%s: hostile input ends in time (%#)", (file, text) => {
    versions(text, file, "", ROOT);
  });

  test("fuzz", () => {
    const pieces = [
      "lockfileVersion: ",
      "'9.0'",
      "# yarn lockfile v1\n",
      "__metadata:\n  version: 10\n",
      "importers:",
      "dependencies:",
      "tool",
      "@",
      ": ",
      '"',
      "'",
      "\n",
      "  ",
      "? ",
      "- ",
      "{",
      "}",
      ",",
    ];
    for (const text of fuzzed(4, pieces, 1500)) {
      for (const file of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"]) {
        versions(text, file, "", ROOT);
      }
    }
  }, 30_000);
});

/** A text of exactly the lockfile limit: the head, the piece repeated, the tail and blanks. */
function full(head: string, piece: (i: number) => string, tail = ""): string {
  const parts = [head];
  let size = head.length + tail.length;
  for (let i = 0; size + piece(i).length <= MAX_LOCKFILE_BYTES; i++) {
    parts.push(piece(i));
    size += piece(i).length;
  }
  return parts.join("") + tail + " ".repeat(MAX_LOCKFILE_BYTES - size);
}

describe("the limits of a lockfile", () => {
  test("one byte over 16 MiB is refused", () => {
    const text = " ".repeat(MAX_LOCKFILE_BYTES + 1);
    for (const file of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"]) {
      expect(versions(text, file, "", ROOT)).toBe("the file is over 16 MiB");
    }
  });

  test.each([
    ["package-lock.json", `[${"1,".repeat(MAX_LOCKFILE_ENTRIES)}1]`],
    ["bun.lock", `[${"1,".repeat(MAX_LOCKFILE_ENTRIES)}1]`],
    ["pnpm-lock.yaml", "a:\n".repeat(MAX_LOCKFILE_ENTRIES + 1)],
    ["yarn.lock", "a:\n".repeat(MAX_LOCKFILE_ENTRIES + 1)],
  ])("%s: too many entries are refused", (file, text) => {
    expect(versions(text, file, "", ROOT)).toBe("it has too many entries");
  });

  test("counts the descriptors of a header against the entries", () => {
    const names = (count: number): string =>
      `__metadata:\n  version: 8\n"${"a@1, ".repeat(count - 2)}a@1":\n  version: 1.0.0\n`;
    // The header of `__metadata` is counted too.
    expect(versions(names(MAX_LOCKFILE_ENTRIES + 1), "yarn.lock", "", ROOT)).toBe(
      "it has too many entries",
    );
    expect(versions(names(MAX_LOCKFILE_ENTRIES), "yarn.lock", "", ROOT)).toEqual({});
  }, 30_000);

  const header = `__metadata:\n  version: 10\n"`;
  test.each<[string, () => string]>([
    ["package-lock.json", () => full("", () => "[")],
    ["package-lock.json", () => full("[", () => "1,", "1]")],
    ["package-lock.json", () => full('{"a":"', () => "\\\\", '"}')],
    ["bun.lock", () => full("", () => "{,")],
    ["bun.lock", () => full("", () => "/**/")],
    ["bun.lock", () => full('{"a":[', () => "[1,],", "]}")],
    ["pnpm-lock.yaml", () => full("", () => "a:\n")],
    ["pnpm-lock.yaml", () => full("", () => ": ")],
    ["yarn.lock", () => full(header, () => "a@b, ", '":\n  version: 1.0.0\n')],
    ["yarn.lock", () => full("", () => "a")],
    ["yarn.lock", () => full(header, (i) => `a${i.toString(36)}@1, `, `z@1":\n  version: 1.0.0\n`)],
  ])(
    "%s: hostile input of the full size ends in time (%#)",
    (file, make) => {
      const text = make();
      timed(() => readLockedVersions(text, file, "", ROOT), FULL_SIZE_LIMIT_MS);
    },
    30_000,
  );
});
