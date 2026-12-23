import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  EXIT_GAPS,
  EXIT_OK,
  EXIT_RUNTIME,
  EXIT_USAGE,
  exitCodeFor,
  exitCodeForCoverage,
} from "../../src/cli/exit.ts";
import {
  ConfigurationError,
  ConnectionError,
  DeadlineError,
  InputFormatError,
  RuntimeError,
  UsageError,
  parseReport,
  parseSnapshot,
  type AuditReport,
} from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { snapshot as sampleSnapshot } from "../model/samples.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";
import { capture, completeSnapshot, fakeCollector, partialSnapshot, tempDir } from "./harness.ts";

const ENV = { env: { NIGHTWELL_DATABASE_URL: "postgresql://stand-in/db" } };
const posix = process.platform !== "win32";

describe("exit codes", () => {
  test("are defined once", () => {
    expect([EXIT_OK, EXIT_USAGE, EXIT_RUNTIME, EXIT_GAPS]).toEqual([0, 2, 3, 4]);
  });

  test("a failure maps by the error kind, and anything unexpected is a runtime error", () => {
    expect(exitCodeFor(new UsageError("x"))).toBe(EXIT_USAGE);
    expect(exitCodeFor(new ConfigurationError("x"))).toBe(EXIT_USAGE);
    expect(exitCodeFor(new InputFormatError("x", null, []))).toBe(EXIT_USAGE);
    expect(exitCodeFor(new ConnectionError("x", "other"))).toBe(EXIT_RUNTIME);
    expect(exitCodeFor(new RuntimeError("x"))).toBe(EXIT_RUNTIME);
    expect(exitCodeFor(new DeadlineError("x"))).toBe(EXIT_RUNTIME);
    expect(exitCodeFor(new Error("x"))).toBe(EXIT_RUNTIME);
    expect(exitCodeFor("x")).toBe(EXIT_RUNTIME);
  });

  test("incomplete coverage is 4 unless the gaps are allowed", () => {
    expect(exitCodeForCoverage(false, false)).toBe(EXIT_OK);
    expect(exitCodeForCoverage(true, false)).toBe(EXIT_GAPS);
    expect(exitCodeForCoverage(true, true)).toBe(EXIT_OK);
  });

  test("a failure outranks incomplete coverage: no report exists to be incomplete", async () => {
    const failing = {
      collectSnapshot: () =>
        Promise.reject(new ConnectionError("The database refused the connection.", "refused")),
    };
    const result = await capture(["audit"], { ...ENV, api: failing });
    expect(result).toMatchObject({ code: EXIT_RUNTIME, out: "" });
    expect(result.err).toBe("nightwell: The database refused the connection.\n");
    // A usage error is found before any connection is made.
    const calls = fakeCollector();
    expect((await capture(["audit", "--timeout", "0"], { ...ENV, api: calls.api })).code).toBe(
      EXIT_USAGE,
    );
    expect(calls.calls).toEqual([]);
  });

  test("a deadline and an unexpected error are runtime errors with fixed wording", async () => {
    const deadline = await capture(["audit"], {
      ...ENV,
      api: {
        collectSnapshot: () => Promise.reject(new DeadlineError("The scan passed its deadline.")),
      },
    });
    expect(deadline).toMatchObject({
      code: EXIT_RUNTIME,
      err: "nightwell: The scan passed its deadline.\n",
    });
    const unexpected = await capture(["audit"], {
      ...ENV,
      api: {
        collectSnapshot: () => Promise.reject(new Error(`${FIXTURE_DATABASE_URL} refused`)),
      },
    });
    expect(unexpected.code).toBe(EXIT_RUNTIME);
    expect(unexpected.err).toContain("An unexpected error stopped the run.");
    expect(unexpected.err).not.toContain(FIXTURE_DATABASE_URL);
  });
});

describe("audit", () => {
  test("writes the report to standard output and nothing else there", async () => {
    const collector = fakeCollector();
    const result = await capture(["audit", "--label", "before"], { ...ENV, api: collector.api });
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    const report = parseReport(result.out);
    expect(report).toMatchObject({
      label: "before",
      created_at: "2026-12-02T10:00:00.000Z",
      inputs: { database: "scanned" },
      exposed_schemas: { source: "assumed" },
      findings: [],
    });
    expect(result.out.endsWith("\n")).toBe(true);
  });

  test("passes the timeout and the signal to the collector, and the flags to the analyzer", async () => {
    const collector = fakeCollector();
    const controller = new AbortController();
    const result = await capture(["audit", "--timeout", "1.5", "--exposed-schemas", "a, b"], {
      ...ENV,
      signal: controller.signal,
      api: collector.api,
    });
    expect(collector.calls).toEqual([
      { connectionString: "postgresql://stand-in/db", deadlineMs: 1500, signal: controller.signal },
    ]);
    expect(parseReport(result.out).exposed_schemas).toEqual({ values: ["a", "b"], source: "flag" });
  });

  test("leaves the deadline to the collector's default when none is given", async () => {
    const collector = fakeCollector();
    await capture(["audit"], { ...ENV, api: collector.api });
    expect(collector.calls[0]).toEqual({ connectionString: "postgresql://stand-in/db" });
  });

  test("an aborted scan ends with the runtime exit code", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await capture(["audit"], {
      ...ENV,
      signal: controller.signal,
      api: {
        collectSnapshot: (options) =>
          options.signal?.aborted === true
            ? Promise.reject(new RuntimeError("The scan was cancelled."))
            : Promise.resolve(completeSnapshot()),
      },
    });
    expect(result).toMatchObject({ code: EXIT_RUNTIME, out: "" });
    expect(result.err).toBe("nightwell: The scan was cancelled.\n");
  });

  test("incomplete coverage exits 4 with the report on standard output and a note on standard error", async () => {
    const collector = fakeCollector(partialSnapshot());
    const result = await capture(["audit"], { ...ENV, api: collector.api });
    expect(result.code).toBe(EXIT_GAPS);
    expect(parseReport(result.out).inputs.database).toBe("incomplete");
    expect(result.err).toContain("coverage is incomplete");
    expect(result.err).toContain("--allow-gaps");
    const allowed = await capture(["audit", "--allow-gaps"], { ...ENV, api: collector.api });
    expect(allowed.code).toBe(EXIT_OK);
    expect(allowed.out).toBe(result.out);
  });

  test("--out writes a new file with mode 600 and keeps standard output empty", async () => {
    const path = join(tempDir(), "report.json");
    const collector = fakeCollector();
    const result = await capture(["audit", "--out", path], { ...ENV, api: collector.api });
    expect(result).toMatchObject({ code: EXIT_OK, out: "" });
    expect(result.err).toBe(`nightwell: wrote ${JSON.stringify(path)}\n`);
    expect(parseReport(readFileSync(path, "utf8")).label).toBeNull();
    if (posix) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("--out never overwrites a file, and refuses before it connects", async () => {
    const path = join(tempDir(), "report.json");
    writeFileSync(path, "keep");
    const collector = fakeCollector();
    const result = await capture(["audit", "--out", path], { ...ENV, api: collector.api });
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("already exists");
    expect(readFileSync(path, "utf8")).toBe("keep");
    expect(collector.calls).toEqual([]);
  });

  test.skipIf(!posix)("--out refuses to write through a link, even a dangling one", async () => {
    const dir = tempDir();
    const target = join(dir, "target");
    const link = join(dir, "link");
    symlinkSync(target, link);
    const result = await capture(["audit", "--out", link], { ...ENV, api: fakeCollector().api });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("symbolic link");
    expect(existsSync(target)).toBe(false);
  });

  test("--out in a missing directory is a configuration error", async () => {
    const result = await capture(["audit", "--out", join(tempDir(), "no", "r.json")], {
      ...ENV,
      api: fakeCollector().api,
    });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("cannot be created");
  });

  describe("with no database input", () => {
    const NO_DATABASE = {
      tls: null,
      connecting_role: null,
      platform: null,
      exposed_schemas: null,
      inputs: { database: "not-provided" },
      findings: [],
    };

    test.each([[[]], [["--format", "json"]], [["--allow-gaps"]], [["--verbose"]]])(
      "%j writes a report, exits 0 and opens no connection",
      async (flags) => {
        const collector = fakeCollector();
        const result = await capture(["audit", ...flags], { api: collector.api, cwd: tempDir() });
        expect(result).toMatchObject({ code: EXIT_OK, err: "" });
        expect(parseReport(result.out)).toMatchObject(NO_DATABASE);
        expect(collector.calls).toEqual([]);
      },
    );

    test("a configuration file is applied, and nothing in it asks for a database or warns", async () => {
      const cwd = tempDir();
      const config = {
        schema_version: 1,
        exposed_schemas: ["web"],
        suppressions: [{ id: "0123456789abcdef", reason: "r", expires: "2020-01-01" }],
      };
      writeFileSync(join(cwd, "nightwell.config.json"), JSON.stringify(config));
      const collector = fakeCollector();
      const result = await capture(["audit"], { api: collector.api, cwd });
      expect(result).toMatchObject({ code: EXIT_OK, err: "" });
      expect(parseReport(result.out)).toMatchObject({
        ...NO_DATABASE,
        config: { path: "nightwell.config.json" },
      });
      expect(collector.calls).toEqual([]);
    });

    test.each([
      [["--db", "env:OTHER"], "OTHER"],
      [["--db", "env:NIGHTWELL_DATABASE_URL"], "NIGHTWELL_DATABASE_URL"],
      [["--ssl-ca", "ca.pem"], "NIGHTWELL_DATABASE_URL"],
      [["--tls-no-verify"], "NIGHTWELL_DATABASE_URL"],
      [["--exposed-schemas", "a"], "NIGHTWELL_DATABASE_URL"],
    ])("%j asks for a database, so an unset variable is an error", async (flags, name) => {
      const collector = fakeCollector();
      const result = await capture(["audit", ...flags], { api: collector.api, cwd: tempDir() });
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err).toContain(`The environment variable ${name} is not set.`);
      expect(collector.calls).toEqual([]);
    });

    test("an empty variable is still an error, and snapshot still needs a database", async () => {
      const empty = await capture(["audit"], { env: { NIGHTWELL_DATABASE_URL: "" } });
      expect(empty).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(empty.err).toContain("is empty");
      const out = join(tempDir(), "catalog.json");
      const snapshot = await capture(["snapshot", "--out", out], { api: fakeCollector().api });
      expect(snapshot).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(snapshot.err).toContain("NIGHTWELL_DATABASE_URL is not set");
      expect(existsSync(out)).toBe(false);
    });

    test("the saved report renders again in both forms", async () => {
      const path = join(tempDir(), "report.json");
      await capture(["audit", "--out", path], { cwd: tempDir() });
      const terminal = await capture(["render", path, "--format", "terminal"]);
      expect(terminal).toMatchObject({ code: EXIT_OK, err: "" });
      expect(terminal.out).toContain("The database was not scanned");
      const json = await capture(["render", path, "--format", "json"]);
      expect(json.out).toBe(readFileSync(path, "utf8"));
    });
  });

  describe("--snapshot", () => {
    function snapshotFile(content: string): string {
      const path = join(tempDir(), "catalog.json");
      writeFileSync(path, content);
      return path;
    }

    test("analyses a snapshot file without a connection", async () => {
      const collector = fakeCollector();
      const path = snapshotFile(canonicalJson(sampleSnapshot));
      const result = await capture(["audit", "--snapshot", path, "--exposed-schemas", "x"], {
        api: collector.api,
      });
      expect(result).toMatchObject({ code: EXIT_OK, err: "" });
      expect(collector.calls).toEqual([]);
      const report: AuditReport = parseReport(result.out);
      expect(report.exposed_schemas).toEqual({ values: ["x"], source: "flag" });
      expect(report.created_at).toBe(sampleSnapshot.header.created_at);
    });

    test("a file that fails its schema is a usage-class error that lists problems, not content", async () => {
      const path = snapshotFile(JSON.stringify({ ...sampleSnapshot, nwc_hostile: "\u001b[31m" }));
      const result = await capture(["audit", "--snapshot", path]);
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err).toContain("The snapshot does not match its schema.");
      expect(result.err).toContain('unknown property "nwc_hostile"');
      expect(result.err).not.toContain("\u001b");
      const invalid = await capture(["audit", "--snapshot", snapshotFile("{")]);
      expect(invalid.code).toBe(EXIT_USAGE);
      expect(invalid.err).toContain("not valid JSON");
    });

    test("a missing file and a directory are configuration errors", async () => {
      const dir = tempDir();
      for (const path of [join(dir, "missing"), dir]) {
        const result = await capture(["audit", "--snapshot", path]);
        expect(result.code).toBe(EXIT_USAGE);
        expect(result.out).toBe("");
      }
    });

    test("a snapshot with a gap exits 4 unless the gaps are allowed", async () => {
      const path = snapshotFile(canonicalJson(partialSnapshot()));
      expect((await capture(["audit", "--snapshot", path])).code).toBe(EXIT_GAPS);
      expect((await capture(["audit", "--snapshot", path, "--allow-gaps"])).code).toBe(EXIT_OK);
    });
  });
});

describe("snapshot", () => {
  test("writes the canonical snapshot to the file and its note to standard error", async () => {
    const path = join(tempDir(), "catalog.json");
    const collector = fakeCollector();
    const result = await capture(["snapshot", "--out", path, "--timeout", "30"], {
      ...ENV,
      api: collector.api,
    });
    expect(result).toMatchObject({ code: EXIT_OK, out: "" });
    expect(readFileSync(path, "utf8")).toBe(canonicalJson(completeSnapshot()));
    expect(parseSnapshot(readFileSync(path, "utf8"))).toEqual(completeSnapshot());
    expect(collector.calls[0]?.deadlineMs).toBe(30_000);
    if (posix) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("--pseudonymize is accepted, and the written file still parses", async () => {
    const path = join(tempDir(), "catalog.json");
    const fixture = readFileSync(SNAPSHOT_PATH, "utf8");
    const collector = fakeCollector(parseSnapshot(fixture));
    const result = await capture(["snapshot", "--pseudonymize", "--out", path], {
      ...ENV,
      api: collector.api,
    });
    expect(result).toMatchObject({ code: EXIT_OK, out: "" });
    const written = readFileSync(path, "utf8");
    expect(parseSnapshot(written).header.label).toBeNull();
    expect(fixture).toContain('"cellars"');
    expect(written).not.toContain("cellars");
    expect(written).not.toBe(fixture);
  });

  test("--pseudonymize is refused by audit as a usage error", async () => {
    const result = await capture(["audit", "--pseudonymize"], ENV);
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("--pseudonymize is not accepted by 'audit'");
  });

  test("never overwrites a file", async () => {
    const path = join(tempDir(), "catalog.json");
    writeFileSync(path, "keep");
    const collector = fakeCollector();
    const result = await capture(["snapshot", "--out", path], { ...ENV, api: collector.api });
    expect(result.code).toBe(EXIT_USAGE);
    expect(readFileSync(path, "utf8")).toBe("keep");
    expect(collector.calls).toEqual([]);
  });

  test("a gap is written and exits 4", async () => {
    const path = join(tempDir(), "catalog.json");
    const result = await capture(["snapshot", "--out", path], {
      ...ENV,
      api: fakeCollector(partialSnapshot()).api,
    });
    expect(result.code).toBe(EXIT_GAPS);
    expect(result.err).toContain("coverage is incomplete");
    expect(existsSync(path)).toBe(true);
    const allowed = await capture(["snapshot", "--allow-gaps", "--out", `${path}.2`], {
      ...ENV,
      api: fakeCollector(partialSnapshot()).api,
    });
    expect(allowed.code).toBe(EXIT_OK);
  });
});
