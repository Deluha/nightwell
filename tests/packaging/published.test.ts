// What `npm publish` would upload, and how large it is, against `package-files.json`. The package is
// built and packed in a temporary directory, so a stale or missing `dist/` plays no part.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

interface Packed {
  size: number;
  unpackedSize: number;
  files: { path: string }[];
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string): unknown => JSON.parse(readFileSync(join(root, path), "utf8"));
const expected = read("tests/packaging/package-files.json") as {
  files: string[];
  size_budget: { max_tarball_bytes: number; max_unpacked_bytes: number };
};
const production = read("scripts/data/production-dependencies.json") as string[];

const BUNDLED = "node_modules/";
/** The package a bundled file belongs to; a nested package counts as itself. */
const owner = (path: string): string => {
  const parts = path.slice(path.lastIndexOf(BUNDLED) + BUNDLED.length).split("/");
  return parts.slice(0, parts[0]?.startsWith("@") === true ? 2 : 1).join("/");
};

/** The one entry of `npm pack --json`: an array, or since npm 12 an object keyed by package name. */
function packedEntry(output: string): Packed {
  const entry = Object.values((JSON.parse(output) ?? {}) as Record<string, Partial<Packed>>)[0];
  if (!Array.isArray(entry?.files)) {
    throw new Error("'npm pack --json' printed no packed entry with a list of files.");
  }
  return entry as Packed;
}

// The root files whose contents packing or the size budget needs. Of the others only the name is
// used, so one that may hold a secret is never opened.
const COPIED = /^(package\.json|\.(git|npm)ignore|README\.md|LICENSE)$/;

let work = "";
let packed: Packed;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "nightwell-pack-"));
  // npm adds some root files whatever `files` says, so every one of them is there to be added.
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (COPIED.test(entry.name)) cpSync(join(root, entry.name), join(work, entry.name));
    else writeFileSync(join(work, entry.name), "");
  }
  const { files } = read("package.json") as { files: string[] };
  for (const path of files) {
    if (path !== "dist/") cpSync(join(root, path), join(work, path), { recursive: true });
  }
  // What is installed comes from the lockfile, not from the list the bundle is held to.
  const lock = read("package-lock.json") as { packages: Record<string, { dev?: boolean }> };
  for (const [path, { dev }] of Object.entries(lock.packages)) {
    if (path !== "" && dev !== true) {
      cpSync(join(root, path), join(work, path), { recursive: true });
    }
  }
  const tsc = join(root, "node_modules/typescript/bin/tsc");
  const build = ["-p", join(root, "tsconfig.build.json"), "--outDir", join(work, "dist")];
  execFileSync(process.execPath, [tsc, ...build], { cwd: root });
  const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: work,
    encoding: "utf8",
    env: { ...process.env, npm_config_offline: "true", npm_config_update_notifier: "false" },
    shell: process.platform === "win32",
    maxBuffer: 16 * 1024 * 1024,
  });
  packed = packedEntry(output);
}, 180_000);

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

const own = (): string[] =>
  packed.files.map((file) => file.path).filter((path) => !path.startsWith(BUNDLED));

test("the packed entry is read from either shape of npm's output", () => {
  const entry = { size: 1, unpackedSize: 2, files: [{ path: "a" }] };
  expect(packedEntry(JSON.stringify([entry]))).toEqual(entry);
  expect(packedEntry(JSON.stringify({ nightwell: entry }))).toEqual(entry);
  for (const none of ["[]", "{}", "null", '{"error":{"code":"E"}}']) {
    expect(() => packedEntry(none)).toThrow("no packed entry");
  }
});

describe("the published package", () => {
  test("holds the listed files and what the sources compile to, and nothing else", () => {
    const sources = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => path.endsWith(".ts"))
      .map((path) => path.slice(0, -".ts".length));
    const compiled = sources.flatMap((name) => [`dist/${name}.d.ts`, `dist/${name}.js`]);
    expect(own().sort()).toEqual([...expected.files, ...compiled].sort());
  });

  test("holds no test, fixture, source map or dotfile of its own", () => {
    const unwanted = /(^|\/)(\.|(tests?|__tests__|fixtures?)\/)|\.(test|spec)\.|\.map$/;
    expect(own().filter((path) => unwanted.test(path))).toEqual([]);
  });

  test("bundles the listed production packages and no other", () => {
    const bundled = packed.files
      .map((file) => file.path)
      .filter((path) => path.startsWith(BUNDLED))
      .map(owner);
    expect([...new Set(bundled)].sort()).toEqual([...production].sort());
  });

  test("is within its size budget", () => {
    expect(packed.size).toBeLessThanOrEqual(expected.size_budget.max_tarball_bytes);
    expect(packed.unpackedSize).toBeLessThanOrEqual(expected.size_budget.max_unpacked_bytes);
  });
});
