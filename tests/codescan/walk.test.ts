import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type * as Fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_IGNORE_PATTERN_LENGTH } from "../../src/codescan/ignore.ts";
import {
  MAX_FILE_BYTES,
  MAX_MATCH_STEPS,
  MAX_NAMED_GAPS,
  MAX_TOTAL_BYTES,
  MAX_TOTAL_IGNORE_BYTES,
  MAX_WALK_ENTRIES,
  MAX_WANTED_FILES,
  walkProject,
  type WalkOptions,
} from "../../src/codescan/walk.ts";
import { RuntimeError } from "../../src/model/errors.ts";

// Permission bits do not bind root, so a refused read is injected.
const denied = new Set<string>();
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  const guard = <A extends unknown[], R>(call: (path: string, ...rest: A) => R) => {
    return (path: string, ...rest: A): R => {
      if (denied.has(path)) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return call(path, ...rest);
    };
  };
  return {
    ...fs,
    readdirSync: guard(fs.readdirSync as (path: string, options?: unknown) => unknown),
    openSync: guard(fs.openSync as (path: string, flags?: unknown) => number),
  };
});

const WINDOWS = process.platform === "win32";
const made: string[] = [];
afterEach(() => {
  denied.clear();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "nightwell-walk-"));
  made.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  // The real path, so injected failures name what the walk sees.
  return realpathSync(root);
}

const walk = (root: string, options: Partial<WalkOptions> = {}) =>
  walkProject({
    root,
    defaultPatterns: [],
    configPatterns: [],
    wanted: () => true,
    ...options,
  });

const mkfifo = (path: string): void => {
  execFileSync("mkfifo", [path]);
};

describe("the project walk", () => {
  it("lists files in code-unit order of their paths", async () => {
    const root = tree({ c: "", "a/z": "", "a.ts": "", a0: "", "B/c": "", "a-b/c": "" });
    expect((await walk(root)).files).toEqual(["B/c", "a-b/c", "a.ts", "a/z", "a0", "c"]);
  });

  it("lists only wanted files and reads them", async () => {
    const root = tree({ "a.ts": "one", "b.md": "two" });
    const found = await walk(root, { wanted: (path) => path.endsWith(".ts") });
    expect(found.files).toEqual(["a.ts"]);
    expect(found.read("a.ts")?.toString()).toBe("one");
    expect(() => found.read("b.md")).toThrow(RuntimeError);
    expect(found.coverage()).toEqual([]);
  });

  it("applies nested ignore files and negation, and counts by source", async () => {
    const root = tree({
      ".gitignore": "*.log\ngone/\n!x.map\n",
      "a.log": "",
      "gone/1": "",
      "gone/2": "",
      "sub/.gitignore": "!keep.log\n",
      "sub/keep.log": "",
      "sub/other.log": "",
      "x.map": "",
      "node_modules/.gitignore": "!*",
      "node_modules/m": "",
      "private/p": "",
    });
    const found = await walk(root, {
      defaultPatterns: ["node_modules/", "*.map"],
      configPatterns: ["private/", "*.log", "node_modules/"],
    });
    expect(found.files).toEqual([".gitignore", "sub/.gitignore"]);
    expect(found.skipped).toEqual({ default: 2, gitignore: 3, config: 2 });
  });

  it("keeps a re-included file and never reads an ignore file above the root", async () => {
    const outer = tree({ ".gitignore": "*", "p/.gitignore": "*.log\n!keep.log\n" });
    writeFileSync(join(outer, "p/keep.log"), "");
    expect((await walk(join(outer, "p"))).files).toEqual([".gitignore", "keep.log"]);
  });

  it.skipIf(WINDOWS)("follows no symbolic link", async () => {
    const outside = tree({ secret: "", "dir/inner": "", rules: "*" });
    const root = tree({ a: "", "d/b": "" });
    symlinkSync(join(outside, "secret"), join(root, "to-file"));
    symlinkSync(join(outside, "dir"), join(root, "to-directory"));
    symlinkSync("..", join(root, "d/loop"));
    symlinkSync("self", join(root, "self"));
    symlinkSync(join(outside, "rules"), join(root, ".gitignore"));
    const found = await walk(root);
    expect(found.files).toEqual(["a", "d/b"]);
    expect(found.links).toBe(5);
    expect(found.coverage()).toEqual([]);
  });

  it.skipIf(WINDOWS)("walks the real root when the root is a link", async () => {
    const root = tree({ a: "" });
    const link = join(tree(), "link");
    symlinkSync(root, link);
    expect((await walk(link)).files).toEqual(["a"]);
  });

  it.skipIf(WINDOWS)("does not read through a directory that became a link", async () => {
    const outside = tree({ a: "outside" });
    const root = tree({ "d/a": "inside", f: "x" });
    const found = await walk(root);
    rmSync(join(root, "d"), { recursive: true });
    symlinkSync(outside, join(root, "d"));
    rmSync(join(root, "f"));
    symlinkSync(join(outside, "a"), join(root, "f"));
    expect(found.read("d/a")).toBeNull();
    expect(found.read("f")).toBeNull();
    expect(found.coverage().map((entry) => [entry.status, entry.detail])).toEqual([
      ["partial", "changed while it was scanned: d/a"],
      ["partial", "changed while it was scanned: f"],
    ]);
  });

  it.skipIf(WINDOWS)("never opens a FIFO", async () => {
    const root = tree({ a: "x", "sub/b": "" });
    mkfifo(join(root, "pipe"));
    mkfifo(join(root, "sub/.gitignore"));
    const found = await walk(root);
    expect(found.files).toEqual(["a", "sub/b"]);
    rmSync(join(root, "a"));
    mkfifo(join(root, "a"));
    expect(found.read("a")).toBeNull();
    expect(found.coverage().map((entry) => entry.status)).toEqual([
      "partial",
      "partial",
      "partial",
      "partial",
    ]);
  });

  it("has the default limits", () => {
    expect([MAX_FILE_BYTES, MAX_WANTED_FILES, MAX_TOTAL_BYTES, MAX_MATCH_STEPS]).toEqual([
      2097152, 50000, 536870912, 2000000000,
    ]);
    expect(MAX_TOTAL_IGNORE_BYTES).toBe(2097152);
  });

  it("names a file over the per-file limit", async () => {
    const found = await walk(tree({ big: "12345", fits: "1234" }), { limits: { fileBytes: 4 } });
    expect(found.read("big")).toBeNull();
    expect(found.read("fits")?.length).toBe(4);
    expect(found.coverage()).toEqual([
      { query: "code-files", status: "limit-exceeded", rows: 1, detail: "over 4 bytes: big" },
    ]);
  });

  it("stops listing at the file limit", async () => {
    const found = await walk(tree({ a: "", b: "", c: "", d: "" }), { limits: { files: 2 } });
    expect(found.files).toEqual(["a", "b"]);
    expect(found.coverage()).toMatchObject([{ status: "limit-exceeded", rows: 1 }]);
  });

  it.each(["gitignore", "config"])(
    "stops listing when %s matching spends the budget",
    async (source) => {
      const patterns = Array.from({ length: 40 }, (_, i) => `x${i}`);
      const files: Record<string, string> = { a: "", b: "", c: "", d: "" };
      if (source === "gitignore") files[".gitignore"] = patterns.join("\n");
      const found = await walk(tree(files), {
        configPatterns: source === "config" ? patterns : [],
        limits: { matchSteps: 100 },
      });
      expect(found.files.length).toBeLessThan(Object.keys(files).length);
      expect(found.coverage()).toEqual([
        {
          query: "code-files",
          status: "limit-exceeded",
          rows: 1,
          detail: "over 100 ignore-matching steps; listing stopped",
        },
      ]);
    },
  );

  it("does not count the default patterns against the budget", async () => {
    const found = await walk(tree({ a: "", "d/b": "", "e.map": "" }), {
      defaultPatterns: ["*.map", "x*y"],
      limits: { matchSteps: 0 },
    });
    expect(found.files).toEqual(["a", "d/b"]);
    expect(found.coverage()).toEqual([]);
  });

  // Three ignore files of 4 bytes each, one above the other.
  const chain = { ".gitignore": "x.a\n", a: "", "d/.gitignore": "x.b\n", "d/b": "", "d/e/c": "" };
  const nested = { ...chain, "d/e/.gitignore": "x.c\n", z: "" };

  it("lists a project just within the total of ignore bytes in full", async () => {
    const found = await walk(tree(nested), { limits: { ignoreBytes: 12 } });
    expect(found.files).toHaveLength(7);
    expect(found.coverage()).toEqual([]);
  });

  it("stops listing at the total of ignore bytes, keeping what it listed", async () => {
    const found = await walk(tree(nested), { limits: { ignoreBytes: 11 } });
    expect(found.files).toEqual([".gitignore", "a", "d/.gitignore", "d/b"]);
    expect(found.coverage()).toEqual([
      {
        query: "code-files",
        status: "limit-exceeded",
        rows: 1,
        detail: "over 11 bytes of ignore files; listing stopped",
      },
    ]);
  });

  it("lists nothing when the root's ignore file passes the total", async () => {
    const found = await walk(tree(nested), { limits: { ignoreBytes: 3 } });
    expect(found.files).toEqual([]);
    expect(found.coverage()).toMatchObject([{ status: "limit-exceeded", rows: 1 }]);
  });

  it("stops reading at the total limit", async () => {
    const found = await walk(tree({ a: "123", b: "123", c: "1" }), { limits: { totalBytes: 4 } });
    expect(found.read("a")?.length).toBe(3);
    expect(found.read("b")).toBeNull();
    expect(found.read("c")).toBeNull();
    expect(found.coverage()).toEqual([
      {
        query: "code-files",
        status: "limit-exceeded",
        rows: 2,
        detail: "not read: over 4 bytes in total",
      },
    ]);
  });

  it("takes a file's own limit, under the total limit", async () => {
    const found = await walk(tree({ big: "123456", lock: "123456", other: "123456" }), {
      limits: { fileBytes: 4, totalBytes: 10 },
    });
    // A file refused for its size is not read, so it costs nothing of the total.
    expect(found.read("big")).toBeNull();
    expect(found.read("lock", 8)?.toString()).toBe("123456");
    expect(found.read("other", 8)).toBeNull();
    expect(found.coverage().map(({ detail }) => detail)).toEqual([
      "over 4 bytes: big",
      "not read: over 10 bytes in total",
    ]);
  });

  it("bounds the number of coverage entries", async () => {
    const names = Array.from({ length: MAX_NAMED_GAPS + 5 }, (_, i) => [`f${i}`, "xx"]);
    const found = await walk(tree(Object.fromEntries(names) as Record<string, string>), {
      limits: { fileBytes: 1 },
    });
    for (const path of found.files) found.read(path);
    const coverage = found.coverage();
    expect(coverage).toHaveLength(MAX_NAMED_GAPS + 1);
    expect(coverage.at(-1)).toMatchObject({ rows: 5, detail: "over 1 bytes: 5 more not named" });
  });

  it("reports ignore patterns past a cap", async () => {
    const long = "a".repeat(MAX_IGNORE_PATTERN_LENGTH + 1);
    const found = await walk(tree({ ".gitignore": long }), { configPatterns: [long] });
    expect(found.coverage()).toMatchObject([
      { query: "code-ignore-files", status: "partial" },
      { query: "code-ignore-files", status: "partial" },
    ]);
  });

  it("reports an ignore file that is not UTF-8", async () => {
    const root = tree();
    writeFileSync(join(root, ".gitignore"), Buffer.from([0xff, 0x0a]));
    expect((await walk(root)).coverage()).toMatchObject([
      { status: "partial", detail: "not valid UTF-8: .gitignore" },
    ]);
  });

  it("reports an unreadable directory, file and ignore file", async () => {
    const root = tree({ "d/x": "", "e/.gitignore": "*", f: "" });
    denied.add(join(root, "d")).add(join(root, "e/.gitignore")).add(join(root, "f"));
    const found = await walk(root);
    expect(found.files).toEqual(["e/.gitignore", "f"]);
    expect(found.read("f")).toBeNull();
    expect(found.coverage().map((entry) => [entry.status, entry.detail])).toEqual([
      ["no-privilege", "cannot be read: d"],
      ["no-privilege", "cannot be read: f"],
      ["no-privilege", "the ignore file cannot be read: e/.gitignore"],
    ]);
  });

  it.skipIf(WINDOWS || process.getuid?.() === 0)(
    "reports a directory without permission",
    async () => {
      const root = tree({ "d/x": "" });
      chmodSync(join(root, "d"), 0o000);
      try {
        expect((await walk(root)).coverage()).toMatchObject([{ status: "no-privilege" }]);
      } finally {
        chmodSync(join(root, "d"), 0o700);
      }
    },
  );

  it("caps the entries it lists, directories and ignored ones included", async () => {
    expect(MAX_WALK_ENTRIES).toBe(500_000);
    const root = tree({ "d/a": "", "d/b.map": "", "e/c": "" });
    const run = (entries: number) =>
      walk(root, { defaultPatterns: ["*.map"], limits: { entries } });
    expect((await run(5)).coverage()).toEqual([]);
    for (const entries of [4, 1]) {
      expect((await run(entries)).coverage()).toEqual([
        {
          query: "code-files",
          status: "limit-exceeded",
          rows: 1,
          detail: `more than ${entries} entries; listing stopped`,
        },
      ]);
    }
    expect((await run(4)).files).toEqual(["d/a"]);
  });

  it("sees an abort while patterns are costly and the entries few", async () => {
    const pattern = `${"*a".repeat(100)}b\n`;
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`${"a".repeat(200)}${i}`, ""]),
    );
    const root = tree({ ".gitignore": pattern.repeat(40), ...files });
    const controller = new AbortController();
    const pending = walk(root, { signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 0);
    await expect(pending).rejects.toThrow("The scan was cancelled.");
  });

  it("sees an abort that arrives after the last yield", async () => {
    const controller = new AbortController();
    const pending = walk(tree({ a: "" }), {
      signal: controller.signal,
      wanted: () => {
        setImmediate(() => {
          controller.abort();
        });
        return true;
      },
    });
    await expect(pending).rejects.toThrow("The scan was cancelled.");
  });

  it("throws for a root that cannot be listed", async () => {
    const root = tree({ a: "" });
    await expect(walk(join(root, "absent"))).rejects.toThrow(RuntimeError);
    await expect(walk(join(root, "a"))).rejects.toThrow(RuntimeError);
    denied.add(root);
    await expect(walk(root)).rejects.toThrow(RuntimeError);
  });

  it.skipIf(WINDOWS)("lists a name with a newline or a control character", async () => {
    const root = tree({ "a\nb": "one", "c\u001b[31m": "" });
    const found = await walk(root);
    expect(found.files).toEqual(["a\nb", "c\u001b[31m"]);
    expect(found.read("a\nb")?.toString()).toBe("one");
  });

  // Other platforms refuse to create such a name.
  it.skipIf(process.platform !== "linux")(
    "counts a name that is not UTF-8 as not read",
    async () => {
      const root = tree({ a: "" });
      writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff])]), "");
      const found = await walk(root);
      expect(found.files).toEqual(["a"]);
      expect(found.coverage()).toMatchObject([{ status: "partial", rows: 1 }]);
    },
  );
});

describe("why a listed file was not read", () => {
  it("is recorded for each way a read fails", async () => {
    const root = tree({ big: "12345", a: "123", b: "123", gone: "", locked: "" });
    const limits = { fileBytes: 4, totalBytes: 5 };
    const walked = await walk(root, { limits });
    denied.add(join(root, "locked"));
    rmSync(join(root, "gone"));
    mkdirSync(join(root, "gone"));
    for (const path of ["a", "b", "big", "gone", "locked"]) walked.read(path);
    expect(Object.fromEntries(walked.unread)).toEqual({
      b: "not-read",
      big: "too-large",
      gone: "not-read",
      locked: "not-read",
    });
  });
});

describe("a file that the configuration ignores", () => {
  it("is not passed over, though the defaults ignore it too", async () => {
    const root = tree({ "node_modules/x/a.ts": "" });
    const defaultPatterns = ["node_modules/"];
    const both = await walk(root, { defaultPatterns, configPatterns: ["node_modules/"] });
    expect(both.passedOver("node_modules/x/a.ts")).toBeNull();
    const byDefault = await walk(root, { defaultPatterns });
    expect(byDefault.passedOver("node_modules/x/a.ts")).toBe("default-ignore");
  });
});
