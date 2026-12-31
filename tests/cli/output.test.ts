import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { EXIT_GAPS, EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import { parseReport } from "../../src/index.ts";
import { MAX_DOCUMENT_BYTES } from "../../src/model/parse.ts";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";
import { capture, fakeCollector, partialSnapshot, tempDir } from "./harness.ts";

const ENV = { NIGHTWELL_DATABASE_URL: "postgresql://stand-in/db" };
const posix = process.platform !== "win32";
const SCAN = (collector = fakeCollector()) => ({ env: ENV, api: collector.api });
// eslint-disable-next-line no-control-regex
const TERMINAL_START = /^(\u001b\[1m)?Nightwell audit · pack /;

describe("--format", () => {
  test("defaults to the terminal summary on a terminal without --out, else JSON", async () => {
    const onTerminal = await capture(["audit"], { ...SCAN(), outIsTty: true });
    expect(onTerminal.out).toMatch(TERMINAL_START);
    expect((await capture(["audit"], { ...SCAN(), outIsTty: false })).out).toMatch(/^\{\n/);
    expect((await capture(["audit"], SCAN())).out).toMatch(/^\{\n/);

    const path = join(tempDir(), "r.txt");
    await capture(["audit", "--out", path], { ...SCAN(), outIsTty: true });
    expect(readFileSync(path, "utf8")).toMatch(/^\{\n/);
  });

  test("an explicit form wins over the defaults", async () => {
    expect(
      (await capture(["audit", "--format", "json"], { ...SCAN(), outIsTty: true })).out,
    ).toMatch(/^\{\n/);
    expect((await capture(["audit", "--format=terminal"], SCAN())).out).toMatch(TERMINAL_START);
    const path = join(tempDir(), "summary.txt");
    await capture(["audit", "--format", "terminal", "--out", path, "--color"], SCAN());
    expect(readFileSync(path, "utf8")).toMatch(TERMINAL_START);
    expect(readFileSync(path, "utf8")).not.toContain("\u001b");
  });

  test("another value is a usage error that does not echo it", async () => {
    const result = await capture(["audit", "--format", "yaml\u001b"], SCAN());
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain(
      "The flag --format takes terminal, json, markdown, html or sarif.",
    );
    expect(result.err).not.toContain("yaml");
  });

  test("--label reaches the terminal summary, encoded", async () => {
    const result = await capture(["audit", "--format", "terminal", "--label", "a\\b"], SCAN());
    expect(result.out).toContain("label: a\\\\b");
  });
});

describe("--out and --force", () => {
  const existing = () => {
    const path = join(tempDir(), "report.json");
    writeFileSync(path, "keep", { mode: 0o644 });
    return path;
  };

  test("without --force an existing file stays and the message names --force", async () => {
    const path = existing();
    const collector = fakeCollector();
    const result = await capture(["audit", "--out", path], SCAN(collector));
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("use --force");
    expect(readFileSync(path, "utf8")).toBe("keep");
    expect(collector.calls).toEqual([]);
  });

  test("--force replaces the file, atomically, with mode 600, leaving no temporary file", async () => {
    const path = existing();
    const result = await capture(["audit", "--out", path, "--force"], SCAN());
    expect(result).toMatchObject({ code: EXIT_OK, out: "" });
    expect(parseReport(readFileSync(path, "utf8")).inputs.database).toBe("scanned");
    expect(readdirSync(join(path, ".."))).toEqual(["report.json"]);
    if (posix) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("--force creates a new file with mode 600", async () => {
    const path = join(tempDir(), "new.json");
    const result = await capture(["audit", "--out", path, "--force"], SCAN());
    expect(result.code).toBe(EXIT_OK);
    expect(existsSync(path)).toBe(true);
    if (posix) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test.skipIf(!posix)(
    "the new file replaces the old one: the old inode is not written to",
    async () => {
      const path = existing();
      const before = statSync(path).ino;
      await capture(["audit", "--out", path, "--force"], SCAN());
      expect(statSync(path).ino).not.toBe(before);
    },
  );

  test.skipIf(!posix)("--force never replaces or writes through a link", async () => {
    const dir = tempDir();
    const target = join(dir, "target");
    const link = join(dir, "link");
    writeFileSync(target, "keep");
    symlinkSync(target, link);
    const collector = fakeCollector();
    const result = await capture(["audit", "--out", link, "--force"], SCAN(collector));
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("symbolic link");
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(statSync(link).isFile()).toBe(true);
    expect(collector.calls).toEqual([]);
    const dangling = join(dir, "dangling");
    symlinkSync(join(dir, "nowhere"), dangling);
    expect((await capture(["audit", "--out", dangling, "--force"], SCAN())).code).toBe(EXIT_USAGE);
    expect(existsSync(join(dir, "nowhere"))).toBe(false);
  });

  test("--force does not replace a directory", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "d"));
    const result = await capture(["audit", "--out", join(dir, "d"), "--force"], SCAN());
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("not a regular file");
  });

  test("--force in a missing directory is a configuration error and leaves nothing behind", async () => {
    const dir = tempDir();
    const result = await capture(["audit", "--out", join(dir, "no", "r.json"), "--force"], SCAN());
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("cannot be created");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("--force without --out is a usage error; snapshot takes --force", async () => {
    const result = await capture(["audit", "--force"], SCAN());
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("The flag --force needs --out <file>.");
    const path = existing();
    const done = await capture(["snapshot", "--out", path, "--force"], SCAN());
    expect(done.code).toBe(EXIT_OK);
    expect(readFileSync(path, "utf8")).toMatch(/^\{/);
  });

  test("a path with a quote, a backslash or a control character is encoded once in messages", async () => {
    // A file that does not exist, so the test needs no name the file system refuses (Windows does).
    const odd = join(tempDir(), 'a"b\\c\u001b');
    const { err } = await capture(["render", odd]);
    expect(err).toContain('a\\"b\\\\c\\x1b');
    expect(err).not.toContain("\u001b");
  });
});

describe("--quiet and --verbose", () => {
  test("--quiet drops every note on standard error and keeps the results and the exit code", async () => {
    const path = join(tempDir(), "r.json");
    const collector = fakeCollector(partialSnapshot());
    const result = await capture(["audit", "--quiet", "--out", path, "--verbose"], SCAN(collector));
    expect(result).toEqual({ code: EXIT_GAPS, out: "", err: "" });
    const printed = await capture(["audit", "--quiet"], SCAN(collector));
    expect(printed.err).toBe("");
    expect(printed.out.length).toBeGreaterThan(0);
  });

  test("--quiet still prints errors", async () => {
    const result = await capture(["audit", "--quiet", "--timeout", "0"], SCAN());
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("nightwell: The flag --timeout takes");
    const failing = await capture(["audit", "--quiet", "--snapshot", join(tempDir(), "none")]);
    expect(failing.err).toContain("cannot be read");
  });

  test("without --quiet the notes are on standard error", async () => {
    const path = join(tempDir(), "r.json");
    const result = await capture(["audit", "--out", path], SCAN());
    expect(result.err).toBe(`nightwell: wrote ${JSON.stringify(path)}\n`);
  });

  test("--verbose prints progress on standard error, never the connection string", async () => {
    const result = await capture(["audit", "--verbose"], {
      env: { NIGHTWELL_DATABASE_URL: FIXTURE_DATABASE_URL },
      api: fakeCollector().api,
    });
    expect(result.err).toContain("nightwell: opening the database connection\n");
    expect(result.err).toContain("nightwell: ran 1 queries\n");
    expect(result.err).toContain("  q: 0 rows, complete\n");
    expect(result.err).toContain("nightwell: analysis done, 0 findings\n");
    expect(result.err).not.toContain(FIXTURE_DATABASE_URL);
    expect(result.out).not.toContain(FIXTURE_DATABASE_URL);
    expect((await capture(["audit"], SCAN())).err).toBe("");
  });

  test("--verbose lists every subject in the terminal summary", async () => {
    const args = ["audit", "--snapshot", SNAPSHOT_PATH, "--format", "terminal"];
    const brief = await capture(args);
    const full = await capture([...args, "--verbose"]);
    expect(full.out.length).toBeGreaterThan(brief.out.length);
    expect(full.out).toContain("certain");
    expect(full.err).toContain("analysis done");
    expect(full.err).not.toContain("opening");
  });
});

describe("colour", () => {
  // [argv, env, outIsTty, expected]
  const matrix: [string[], Record<string, string>, boolean, boolean][] = [
    [[], {}, false, false],
    [[], {}, true, true],
    [[], { NO_COLOR: "1" }, true, false],
    [[], { NO_COLOR: "" }, true, true],
    [[], { TERM: "dumb" }, true, false],
    [[], { TERM: "xterm" }, true, true],
    [[], { FORCE_COLOR: "1" }, false, true],
    [[], { FORCE_COLOR: "0" }, false, false],
    [[], { FORCE_COLOR: "" }, false, false],
    [[], { FORCE_COLOR: "1", NO_COLOR: "1" }, false, true],
    [[], { FORCE_COLOR: "1", TERM: "dumb" }, true, true],
    [["--color"], {}, false, true],
    [["--color"], { NO_COLOR: "1" }, true, true],
    [["--color"], { TERM: "dumb" }, true, true],
    [["--no-color"], {}, true, false],
    [["--no-color"], { FORCE_COLOR: "1" }, true, false],
    [["--color", "--no-color"], {}, true, false],
    [["--no-color", "--color"], {}, false, true],
    [["--no-color", "--color", "--no-color"], { FORCE_COLOR: "1" }, true, false],
  ];

  test.each(matrix)(
    "%j with %j on a terminal %s gives colour %s",
    async (argv, env, tty, expected) => {
      const result = await capture(["audit", "--format", "terminal", ...argv], {
        ...SCAN(),
        env: { ...ENV, ...env },
        outIsTty: tty,
      });
      expect(result.out.includes("\u001b[")).toBe(expected);
    },
  );

  test("JSON never carries colour, and neither does a file", async () => {
    const forced = { ...SCAN(), env: { ...ENV, FORCE_COLOR: "1" }, outIsTty: true };
    expect((await capture(["audit", "--format", "json", "--color"], forced)).out).not.toContain(
      "\u001b",
    );
    const path = join(tempDir(), "s.txt");
    await capture(["audit", "--format", "terminal", "--out", path, "--color"], forced);
    expect(readFileSync(path, "utf8")).not.toContain("\u001b");
  });
});

describe("render", () => {
  function reportFile(content: string): string {
    const path = join(tempDir(), "report.json");
    writeFileSync(path, content);
    return path;
  }

  test("renders a saved report without scanning, in either form", async () => {
    const collector = fakeCollector();
    const audited = await capture(["audit", "--label", "saved"], SCAN(collector));
    const path = reportFile(audited.out);
    collector.calls.length = 0;

    const terminal = await capture(["render", path, "--format", "terminal"], {
      api: collector.api,
    });
    expect(terminal).toMatchObject({ code: EXIT_OK, err: "" });
    expect(terminal.out).toMatch(TERMINAL_START);
    expect(terminal.out).toContain("label: saved");
    expect(collector.calls).toEqual([]);

    expect((await capture(["render", path], { outIsTty: true })).out).toMatch(TERMINAL_START);
    expect((await capture(["render", path])).out).toBe(audited.out);
    expect((await capture(["render", "--format", "json", path])).out).toBe(audited.out);
  });

  test("takes --out, --force, --quiet, --verbose and the colour flags", async () => {
    const path = reportFile((await capture(["audit"], SCAN())).out);
    const out = join(tempDir(), "copy.json");
    const first = await capture(["render", path, "--out", out]);
    expect(first.err).toBe(`nightwell: wrote ${JSON.stringify(out)}\n`);
    expect((await capture(["render", path, "--out", out])).code).toBe(EXIT_USAGE);
    expect((await capture(["render", path, "--out", out, "--force", "--quiet"])).err).toBe("");
    if (posix) expect(statSync(out).mode & 0o777).toBe(0o600);
    const coloured = await capture(["render", path, "--format", "terminal", "--color"]);
    expect(coloured.out).toContain("\u001b[");
    expect(
      (await capture(["render", path, "--format", "terminal", "--color", "--no-color"])).out,
    ).not.toContain("\u001b");
  });

  test("an incomplete database input exits 4 unless --allow-gaps", async () => {
    const audited = await capture(["audit"], SCAN(fakeCollector(partialSnapshot())));
    const path = reportFile(audited.out);
    const result = await capture(["render", path]);
    expect(result.code).toBe(EXIT_GAPS);
    expect(result.err).toContain("--allow-gaps");
    expect(result.out).toBe(audited.out);
    expect((await capture(["render", path, "--allow-gaps"])).code).toBe(EXIT_OK);
    const summary = await capture(["render", path, "--format", "terminal", "--allow-gaps"]);
    expect(summary.out).toContain("Coverage gaps\n  p  no-privilege");
  });

  test("needs exactly one report file", async () => {
    for (const argv of [["render"], ["render", "a", "b"]]) {
      const result = await capture(argv);
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err).toContain("Run 'nightwell --help' for usage.");
    }
    expect((await capture(["render", "--label", "x", "f"])).err).toContain(
      "--label is not accepted by 'render'",
    );
  });

  test("a file that is missing, too large or not a report is refused with the usage exit code", async () => {
    const dir = tempDir();
    expect((await capture(["render", join(dir, "none")])).code).toBe(EXIT_USAGE);
    const big = join(dir, "big.json");
    writeFileSync(big, "");
    truncateSync(big, MAX_DOCUMENT_BYTES + 1);
    const tooBig = await capture(["render", big]);
    expect(tooBig.code).toBe(EXIT_USAGE);
    expect(tooBig.err).toContain("is larger than");
    const wrong = await capture(["render", reportFile("{}")]);
    expect(wrong).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(wrong.err).toContain("The report does not match its schema.");
    expect((await capture(["render", reportFile("{")])).err).toContain("not valid JSON");
  });
});
