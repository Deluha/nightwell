import { chmodSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { EXIT_USAGE } from "../../src/cli/exit.ts";
import { FIXTURE_DATABASE_URL as URL_TEXT } from "../collect/fixture-url.ts";
import { capture, fakeCollector, tempDir } from "./harness.ts";

const posix = process.platform !== "win32";

async function connectionFrom(db: string[], setup: Parameters<typeof capture>[1] = {}) {
  const collector = fakeCollector();
  const result = await capture(["audit", ...db], { ...setup, api: collector.api });
  return { result, used: collector.calls.map((call) => call.connectionString) };
}

function secretFile(content = `${URL_TEXT}\n`, mode = 0o600): string {
  const path = join(tempDir(), "db.url");
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

function expectNoSecret(...texts: string[]): void {
  for (const text of texts) {
    expect(text).not.toContain(URL_TEXT);
    expect(text).not.toContain("postgres:postgres");
  }
}

describe("--db sources", () => {
  test("the default is env:NIGHTWELL_DATABASE_URL", async () => {
    const { result, used } = await connectionFrom([], {
      env: { NIGHTWELL_DATABASE_URL: ` ${URL_TEXT} ` },
    });
    expect(result.code).toBe(0);
    expect(used).toEqual([URL_TEXT]);
    expectNoSecret(result.out, result.err);
  });

  test("env:NAME reads that variable", async () => {
    const { used } = await connectionFrom(["--db", "env:OTHER"], { env: { OTHER: URL_TEXT } });
    expect(used).toEqual([URL_TEXT]);
  });

  test.each([
    [{}, "is not set"],
    [{ V: "  " }, "is empty"],
  ])("env:V with %j is a configuration error", async (env, reason) => {
    const { result, used } = await connectionFrom(["--db", "env:V"], { env });
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("V");
    expect(result.err).toContain(reason);
    expect(used).toEqual([]);
  });

  test("env: with a bad name is refused without echoing it", async () => {
    const { result } = await connectionFrom(["--db", `env:${URL_TEXT}`]);
    expect(result.code).toBe(EXIT_USAGE);
    expectNoSecret(result.out, result.err);
  });

  test("a connection string over the length cap is refused", async () => {
    const { result } = await connectionFrom(["--db", "env:V"], { env: { V: "x".repeat(5000) } });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("longer than");
  });

  test("file:PATH reads an owner-only file and trims it", async () => {
    const path = secretFile();
    const { result, used } = await connectionFrom(["--db", `file:${path}`]);
    expect(result.code).toBe(0);
    expect(used).toEqual([URL_TEXT]);
    expectNoSecret(result.out, result.err);
  });

  test.skipIf(!posix)("file:PATH refuses a file open to group or others", async () => {
    for (const mode of [0o640, 0o604, 0o660, 0o644, 0o602]) {
      const path = secretFile(URL_TEXT, mode);
      const { result, used } = await connectionFrom(["--db", `file:${path}`]);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain(path);
      expect(result.err).toContain("chmod 600");
      expect(used).toEqual([]);
      expectNoSecret(result.out, result.err);
    }
  });

  test.skipIf(!posix)("file:PATH does not follow a link", async () => {
    const target = secretFile();
    const link = join(tempDir(), "link");
    symlinkSync(target, link);
    const { result, used } = await connectionFrom(["--db", `file:${link}`]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("symbolic link");
    expect(used).toEqual([]);
  });

  test("file:PATH refuses a missing path, a directory and an empty file", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sub"), { mode: 0o700 });
    for (const [path, reason] of [
      [join(dir, "missing"), "cannot be read"],
      [join(dir, "sub"), "not a regular file"],
      [secretFile("\n"), "is empty"],
    ] as const) {
      const { result } = await connectionFrom(["--db", `file:${path}`]);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain(reason);
    }
  });

  test("file:PATH refuses a file over the size cap", async () => {
    const { result } = await connectionFrom(["--db", `file:${secretFile("x".repeat(9000))}`]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("larger than");
  });

  test("a path with control characters is encoded in the message", async () => {
    const { result } = await connectionFrom(["--db", "file:/no/\u001b[2Jsuch"]);
    expect(result.err).toContain("\\u001b[2J");
    expect(result.err).not.toContain("\u001b");
  });

  test("- reads standard input, trimmed", async () => {
    const { result, used } = await connectionFrom(["--db", "-"], { stdin: `\n${URL_TEXT}\n` });
    expect(result.code).toBe(0);
    expect(used).toEqual([URL_TEXT]);
    expectNoSecret(result.out, result.err);
  });

  test("- with empty standard input is a configuration error", async () => {
    const { result } = await connectionFrom(["--db", "-"], { stdin: "" });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("standard input is empty");
  });

  test("a literal URL is accepted with a one-line warning that never shows it", async () => {
    for (const url of [URL_TEXT, URL_TEXT.replace("postgresql:", "postgres:")]) {
      const { result, used } = await connectionFrom(["--db", url]);
      expect(result.code).toBe(0);
      expect(used).toEqual([url]);
      expect(result.err.split("\n").filter((line) => line !== "")).toHaveLength(1);
      expect(result.err).toContain("shell history");
      expectNoSecret(result.out, result.err);
    }
  });

  test("anything else is refused without echoing it", async () => {
    const { result, used } = await connectionFrom(["--db", "mysql://u:hunter2@h/d"]);
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).not.toContain("hunter2");
    expect(used).toEqual([]);
  });
});
