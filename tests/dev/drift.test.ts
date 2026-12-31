// The drift watch: the probe's comparison, its result file and the issue. The file is data from software
// nobody here reviewed, so the reader refuses anything outside its shape.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { parse } from "yaml";
import {
  compareAreas,
  compareSnapshots,
  comparisonOf,
  entriesOf,
  manifestDifference,
  missingEntries,
} from "../../scripts/dev/drift-probe.ts";
import { ISSUE_TITLE, loadResult, publish, renderIssue } from "../../scripts/dev/drift-report.ts";
import {
  difference,
  type DriftDifference,
  MAX_RESULT_BYTES,
  readResult,
  writeResult,
} from "../../scripts/dev/drift-result.ts";
import { loadQueries } from "../../src/collect/queries.ts";
import { parseSnapshot } from "../../src/index.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";

const RUN = "https://github.com/example/example/actions/runs/1";
const HOSTILE = "```\n@someone [x](https://example.com) \u001b[31m<img src=x> \u202e #1 //";

const same = {
  outcome: "compared",
  cli: "3.4.0",
  images: [],
  differences: [],
  incomplete: [],
} as const;
const differs = (...sides: Parameters<typeof difference>): DriftDifference => {
  const found = difference(...sides);
  if (found === null) throw new Error("the two sides are equal");
  return found;
};
const drifted = {
  ...same,
  images: ["supabase/postgres:18.1.0.001"],
  differences: [differs("rules", ["old one"], ["new one", HOSTILE])],
};

describe("the result file", () => {
  test("what is written reads back, with hostile text made harmless", () => {
    const back = readResult(
      writeResult({ ...drifted, images: [...drifted.images], incomplete: [], cli: HOSTILE }),
    );
    expect(back.differences[0]?.removed).toEqual({ total: 1, first: ["old one"] });
    expect(back.differences[0]?.added.total).toBe(2);
    expect(JSON.stringify(back)).not.toMatch(/`|@|\/\/|\\/);
  });

  test("equal sets are no difference, and a long list keeps its total", () => {
    expect(difference("rules", ["a", "b"], ["b", "a"])).toBeNull();
    const many = Array.from({ length: 500 }, (_, index) => `item ${String(index)}`);
    const found = difference("inventory", [], many);
    expect(found?.added.total).toBe(500);
    expect(found?.added.first).toHaveLength(20);
  });

  test("counts every item, and lists each name once, in order", () => {
    const found = difference("snapshot", [], ["b 1", "a 1", "a 2"], (item) => item.slice(0, 1));
    expect(found?.added).toEqual({ total: 3, first: ["a", "b"] });
  });

  test("the writer refuses what its reader would", () => {
    const six = Array.from({ length: 6 }, () => differs("rules", [], ["a"]));
    expect(() => writeResult({ ...same, images: [], differences: six, incomplete: [] })).toThrow(
      "cap",
    );
  });

  test("the largest result fits its cap", () => {
    const long = Array.from({ length: 50 }, (_, index) => `${String(index)}${"x".repeat(400)}`);
    const areas = ["versions", "manifest", "rules", "inventory", "snapshot"] as const;
    const differences = areas.map((area) =>
      differs(
        area,
        long,
        long.map((item) => `y${item}`),
      ),
    );
    const text = writeResult({
      outcome: "compare-failed",
      cli: "x".repeat(400),
      images: long,
      differences,
      incomplete: [...areas],
    });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
  });

  const valid = JSON.parse(
    writeResult({ ...drifted, images: [...drifted.images], incomplete: [] }),
  ) as Record<string, unknown>;
  const area = {
    area: "rules",
    added: { total: 1, first: ["a"] },
    removed: { total: 0, first: [] },
  };
  test.each<[string, unknown]>([
    ["another key", { ...valid, extra: 1 }],
    ["another key in a difference", { ...valid, differences: [{ ...area, extra: 1 }] }],
    ["a key that sorts last", { ...valid, zzz: 1 }],
    ["a missing key", { format_version: 1 }],
    ["a list", []],
    ["another version", { ...valid, format_version: 2 }],
    ["an unknown outcome", { ...valid, outcome: "fine" }],
    ["a code fence", { ...valid, cli: "```" }],
    ["an account", { ...valid, cli: "@someone" }],
    ["an address", { ...valid, images: ["https://example.com"] }],
    ["a line break", { ...valid, cli: "a\nb" }],
    ["a line break at the end", { ...valid, cli: "a\n" }],
    ["text over its cap", { ...valid, cli: "a".repeat(161) }],
    ["too many images", { ...valid, images: Array.from({ length: 21 }, () => "a") }],
    ["too many areas", { ...valid, differences: Array.from({ length: 6 }, () => area) }],
    ["an unknown area", { ...valid, differences: [{ ...area, area: "other" }] }],
    [
      "a total below its list",
      { ...valid, differences: [{ ...area, added: { total: 0, first: ["a"] } }] },
    ],
    [
      "a total that is text",
      { ...valid, differences: [{ ...area, added: { total: "1", first: ["a"] } }] },
    ],
    [
      "an unknown area not compared",
      { ...valid, outcome: "compare-failed", incomplete: ["other"] },
    ],
    [
      "an area not compared twice",
      { ...valid, outcome: "compare-failed", incomplete: ["rules", "rules"] },
    ],
    ["an area not compared after a comparison", { ...valid, incomplete: ["rules"] }],
    [
      "an area not compared after a failed start",
      { ...valid, outcome: "start-failed", incomplete: ["rules"] },
    ],
    ["differences where no area was compared", { ...valid, outcome: "compare-failed" }],
    ...(["added", "removed"] as const).flatMap((side) =>
      (
        [
          ["a fence", "```"],
          ["an account", "@someone"],
          ["a line break", "a\nb"],
        ] as const
      ).map(([what, text]): [string, unknown] => [
        `${what} in ${side}.first`,
        { ...valid, differences: [{ ...area, [side]: { total: 1, first: [text] } }] },
      ]),
    ),
  ])("the reader refuses %s", (_name, value) => {
    expect(() => readResult(JSON.stringify(value))).toThrow(/^drift result: /);
  });

  test("the reader refuses text over the size cap and text that is not JSON", () => {
    expect(() => readResult(" ".repeat(MAX_RESULT_BYTES + 1))).toThrow("size cap");
    expect(() => readResult("{")).toThrow("not JSON");
  });

  test("text that is empty still has a value", () => {
    expect(
      readResult(writeResult({ ...same, cli: "", images: [], differences: [], incomplete: [] }))
        .cli,
    ).toBe("?");
  });

  test("a total is a whole number up to its cap", () => {
    const withTotal = (total: number) =>
      JSON.stringify({
        ...valid,
        differences: [{ ...area, added: { total, first: ["a"] } }],
      });
    expect(readResult(withTotal(1_000_000)).differences[0]?.added.total).toBe(1_000_000);
    expect(() => readResult(withTotal(1_000_001))).toThrow("out of range");
    expect(() => readResult(withTotal(1.5))).toThrow("not a number");
  });
});

describe("loading the result", () => {
  let directory = "";
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "nightwell-drift-test-"));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  test("a valid file loads; a missing, malformed or oversized one, or a directory, does not", () => {
    const path = join(directory, "result.json");
    expect(loadResult(path)).toBeNull();
    writeFileSync(path, writeResult({ ...same, images: [], differences: [], incomplete: [] }));
    expect(loadResult(path)?.outcome).toBe("compared");
    writeFileSync(path, "{}");
    expect(loadResult(path)).toBeNull();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    writeFileSync(path, " ".repeat(MAX_RESULT_BYTES + 1));
    expect(loadResult(path)).toBeNull();
    expect(loadResult(directory)).toBeNull();
    // Refused before the read, and the reason is logged.
    expect(log.mock.calls).toEqual([
      ["drift result: not a file within its size cap"],
      ["drift result: not a file within its size cap"],
    ]);
    writeFileSync(path, "secret, not JSON");
    expect(loadResult(path)).toBeNull();
    expect(log).toHaveBeenLastCalledWith("drift result: not JSON");
    log.mockRestore();
  });

  test.skipIf(process.platform === "win32")("a link is not followed", () => {
    const target = join(directory, "target.json");
    writeFileSync(target, writeResult({ ...same, images: [], differences: [], incomplete: [] }));
    symlinkSync(target, join(directory, "link.json"));
    expect(loadResult(join(directory, "link.json"))).toBeNull();
  });
});

describe("the issue", () => {
  const read = (value: Parameters<typeof writeResult>[0]) => readResult(writeResult(value));

  test("shows a difference as fenced text", () => {
    const issue = renderIssue(
      read({ ...drifted, images: [...drifted.images], incomplete: [] }),
      RUN,
    );
    expect(issue.drift).toBe(true);
    const fences = issue.body.split("\n").filter((line) => line.includes("```"));
    expect(fences).toEqual(["```text", "```"]);
    expect(issue.body).toContain("  newest only: 2\n");
    expect(issue.body).toContain("  committed only: 1\n    old one\n");
    expect(issue.body).not.toContain("@");
    expect(issue.body).toContain("\nimage: supabase/postgres:18.1.0.001\n");
    expect(issue.body).toContain(`\nRun: ${RUN}\n`);
  });

  test("says how many more there are, and what a manifest difference is", () => {
    const many = Array.from({ length: 23 }, (_, index) => `db.${String(index)}`);
    const found = differs("manifest", [], many);
    const issue = renderIssue(
      read({ ...same, images: [], differences: [found], incomplete: [] }),
      RUN,
    );
    expect(issue.body).toContain("manifest\n  entries not found: 23\n");
    expect(issue.body).toContain("    and 3 more\n");
  });

  test("reports a failed start, a failed comparison and a missing result", () => {
    for (const outcome of ["start-failed", "compare-failed"] as const) {
      expect(
        renderIssue(read({ ...same, outcome, images: [], differences: [], incomplete: [] }), RUN)
          .drift,
      ).toBe(true);
    }
    const missing = renderIssue(null, RUN);
    expect(missing.drift).toBe(true);
    expect(missing.body).toContain("no readable result");
  });

  test("names the areas not fully compared, or says that none was compared", () => {
    const failed = (incomplete: DriftDifference["area"][]) =>
      read({ ...same, outcome: "compare-failed", images: [], differences: [], incomplete });
    expect(renderIssue(failed(["manifest", "rules"]), RUN).body).toContain(
      "Not fully compared: manifest, rules.\n",
    );
    expect(renderIssue(failed([]), RUN).body).toContain("No area was compared.\n");
    for (const outcome of ["compared", "start-failed"] as const) {
      expect(renderIssue({ ...failed([]), outcome }, RUN).body).not.toContain("No area was");
    }
  });

  const clean = renderIssue(read({ ...same, images: [], differences: [], incomplete: [] }), RUN);
  const drift = { drift: true, body: "body" };
  const own = { number: 7, title: ISSUE_TITLE, user: { login: "github-actions[bot]" } };

  /** Answers the list requests page by page, and records every write. */
  function service(...pages: object[][]) {
    const reads: string[] = [];
    const writes: unknown[] = [];
    let page = 0;
    return {
      reads,
      writes,
      request: (method: string, path: string, body?: object): Promise<unknown> => {
        if (method === "GET") {
          reads.push(path);
          return Promise.resolve(pages[page++] ?? []);
        }
        writes.push([method, path, body]);
        return Promise.resolve({});
      },
    };
  }

  test("is opened once, then updated, also on a later page", async () => {
    const none = service([]);
    expect(await publish(drift, none.request)).toBe("opened");
    expect(none.reads).toEqual(["issues?state=open&per_page=100&page=1"]);
    expect(none.writes).toEqual([["POST", "issues", { title: ISSUE_TITLE, body: "body" }]]);

    const others = Array.from({ length: 100 }, (_, index) => ({
      ...own,
      number: index,
      title: "x",
    }));
    const later = service(others, [own]);
    expect(await publish(drift, later.request)).toBe("updated");
    expect(later.reads).toEqual([
      "issues?state=open&per_page=100&page=1",
      "issues?state=open&per_page=100&page=2",
    ]);
    expect(later.writes).toEqual([["PATCH", "issues/7", { body: "body" }]]);
  });

  test("is looked for on a bounded number of pages", async () => {
    let lists = 0;
    const full = Array.from({ length: 100 }, () => ({ ...own, title: "x" }));
    await publish(drift, (method) => {
      if (method === "GET") lists += 1;
      return Promise.resolve(lists > 60 ? [] : full);
    });
    expect(lists).toBe(50);
  });

  test("of someone else, or a pull request, with the same title is left alone", async () => {
    const theirs = service([
      { ...own, user: { login: "someone" } },
      { ...own, user: null },
      { ...own, pull_request: {} },
    ]);
    expect(await publish(drift, theirs.request)).toBe("opened");
    expect(theirs.writes).toHaveLength(1);
  });

  test("with nothing to report is updated when open, and never opened", async () => {
    expect(clean.drift).toBe(false);
    const none = service([]);
    expect(await publish(clean, none.request)).toBe("nothing to report");
    expect(none.writes).toEqual([]);
    const open = service([own]);
    expect(await publish(clean, open.request)).toBe("updated");
  });
});

describe("the probe", () => {
  const report = (statuses: [string, string?][], file = { status: "failed", message: "" }) =>
    JSON.stringify({
      testResults: [
        {
          ...file,
          assertionResults: statuses.map(([status, message], index) => ({
            title: `db.${String(index)} exists in the running fixture`,
            status,
            failureMessages: message === undefined ? [] : [message],
          })),
        },
      ],
    });
  const absent = "AssertionError: expected [ '#0: table not found' ] to deeply equal []";

  test("lists the entries it looked up and did not find", () => {
    expect(missingEntries(report([["passed"], ["failed", absent]]))).toEqual({
      missing: ["db.1"],
      notLookedUp: [],
    });
  });

  test.each<[string, [string, string?], string]>([
    [
      "a lost connection",
      ["failed", "Error: psql exited with 2\n at x"],
      "Error: psql exited with 2",
    ],
    ["a timeout", ["failed", "TestTimeoutError: late."], "TestTimeoutError: late."],
    ["a skipped test", ["skipped"], "no failure message, status skipped"],
    ["a failure without a message", ["failed"], "no failure message, status failed"],
  ])("does not call an entry missing after %s", (_name, second, reason) => {
    expect(missingEntries(report([["failed", absent], second]))).toEqual({
      missing: ["db.0"],
      notLookedUp: [{ id: "db.1", reason }],
    });
  });

  test.each<[string, string]>([
    ["an error outside a test", report([["passed"]])],
    [
      "an error beside a failed test",
      report([["failed", absent]], { status: "failed", message: "x" }),
    ],
    ["no tests", report([], { status: "passed", message: "" })],
  ])("gives nothing after %s", (_name, text) => {
    expect(() => missingEntries(text)).toThrow("did not run");
  });

  test("reports what is absent, and names the area when an entry was not looked up", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const text = report([
      ["failed", absent],
      ["failed", "Error: the query failed with SQLSTATE 42P01"],
    ]);
    const comparison = compareAreas([["manifest", (partly) => manifestDifference(text, partly)]]);
    expect(log.mock.calls).toEqual([
      ["manifest entry not looked up: db.1: Error: the query failed with SQLSTATE 42P01"],
    ]);
    log.mockRestore();
    const result = readResult(writeResult({ ...same, ...comparison, images: [] }));
    const { body } = renderIssue(result, RUN);
    expect(body).toContain("Not fully compared: manifest.\n");
    expect(body).toContain("manifest\n  entries not found: 1\n    db.0\n");
  });

  test("logs a forged command as harmless text", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const forged = "x\r::add-mask::y ##[error]z \u001b[31m";
    manifestDifference(report([["failed", forged]]), () => undefined);
    const line = String(log.mock.calls[0]?.[0]);
    log.mockRestore();
    expect(line.startsWith("manifest entry not looked up: ")).toBe(true);
    expect(line).not.toContain("##[");
    expect(line).not.toMatch(/\p{Cc}/u);
  });

  const subject = (name: string) => ({
    kind: "table",
    schema: "public",
    name,
    signature: null,
    parent: null,
  });
  const grant = { on: "table", schema: "public", name: "t", signature: null, grantor: "owner" };
  const snapshot = {
    header: {},
    dependencies: [
      { from: subject("a"), to: subject("b") },
      { from: subject("a"), to: subject("c") },
    ],
    grants: [
      { ...grant, grantee: "anon", privilege: "SELECT" },
      { ...grant, grantee: "anon", privilege: "INSERT" },
    ],
  } as unknown as CatalogSnapshot;

  test("names each snapshot entry by what identifies it", () => {
    expect([...entriesOf(snapshot).values()]).toEqual([
      "dependencies table public.a table public.b",
      "dependencies table public.a table public.c",
      "grants table anon SELECT owner public t",
      "grants table anon INSERT owner public t",
    ]);
  });

  test("keeps the other areas' differences, and names an area that throws", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const comparison = compareAreas([
      ["versions", () => differs("versions", [], ["a"])],
      [
        "rules",
        () => {
          throw new Error("no");
        },
      ],
      ["inventory", () => null],
      ["manifest", () => differs("manifest", [], ["b"])],
    ]);
    expect(comparison.outcome).toBe("compare-failed");
    expect(comparison.incomplete).toEqual(["rules"]);
    expect(comparison.differences.map(({ area }) => area)).toEqual(["versions", "manifest"]);
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
    expect(compareAreas([["rules", () => null]])).toEqual({
      outcome: "compared",
      differences: [],
      incomplete: [],
    });
  });

  const committed = parseSnapshot(readFileSync(SNAPSHOT_PATH, "utf8"));
  const passing = () => report([["passed"]], { status: "passed", message: "" });

  test("finds no difference between the committed snapshot and itself", () => {
    expect(compareSnapshots(committed, committed, passing)).toEqual({
      outcome: "compared",
      differences: [],
      incomplete: [],
    });
  });

  // The workflow document says that an area the issue does not name was compared in full.
  test("has a committed snapshot whose every query is complete", () => {
    expect(committed.coverage.length).toBeGreaterThan(0);
    expect(committed.coverage.filter(({ status }) => status !== "complete")).toEqual([]);
    // relation-check is the pre-check of another query's `requires`: the collector gives it no entry.
    const names = loadQueries()
      .map(({ name }) => name)
      .filter((name) => name !== "relation-check");
    expect(committed.coverage.map(({ query }) => query).sort()).toEqual(names.sort());
  });

  const fromSnapshot = ["versions", "rules", "inventory", "snapshot"];

  test("names the four snapshot areas as incomplete when a query is not complete", () => {
    const fresh = structuredClone(committed);
    const failed = ["cron-jobs", "routines"];
    fresh.coverage = fresh.coverage.map((entry) =>
      failed.includes(entry.query) ? { ...entry, status: "partial", detail: "42703" } : entry,
    );
    fresh.cron_jobs = [];
    fresh.routines = [];
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const comparison = compareSnapshots(committed, fresh, passing);
    expect(log.mock.calls).toEqual([
      ["collector query not complete: cron-jobs: partial: 42703"],
      ["collector query not complete: routines: partial: 42703"],
    ]);
    log.mockRestore();
    expect(comparison.outcome).toBe("compare-failed");
    expect(comparison.incomplete).toEqual(fromSnapshot);
    expect(comparison.differences.map(({ area }) => area)).toEqual([
      "rules",
      "inventory",
      "snapshot",
    ]);
    const result = readResult(writeResult({ ...same, ...comparison, images: [] }));
    expect(renderIssue(result, RUN).body).toContain(
      "Not fully compared: versions, rules, inventory, snapshot.\n",
    );
  });

  test("cleans what it logs of a query, and names the query's status", () => {
    const fresh = structuredClone(committed);
    fresh.coverage = fresh.coverage.map((entry) =>
      entry.query === "routines" ? { ...entry, status: "partial", detail: "a\n@b" } : entry,
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    compareSnapshots(committed, fresh, passing);
    expect(log.mock.calls).toEqual([["collector query not complete: routines: partial: a??b"]]);
    log.mockRestore();
    expect([...entriesOf(fresh).values()]).toContain("coverage routines partial");
  });

  test("does not count a query that was not complete in the committed snapshot either", () => {
    const partial = structuredClone(committed);
    partial.coverage = partial.coverage.map((entry) => ({ ...entry, status: "partial" }));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(compareSnapshots(partial, partial, passing).incomplete).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test("counts a query absent from the coverage as not complete", () => {
    const fresh = structuredClone(committed);
    fresh.coverage = fresh.coverage.filter((entry) => entry.query !== "routines");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const comparison = compareSnapshots(committed, fresh, passing);
    expect(log.mock.calls).toEqual([["collector query not complete: routines: absent"]]);
    log.mockRestore();
    expect(comparison.incomplete).toEqual(fromSnapshot);
  });

  test("reports a difference in every area, each on its side", () => {
    const fresh = structuredClone(committed);
    fresh.extensions = fresh.extensions.map((extension) =>
      extension.name === "vector" ? { ...extension, version: "9.9.9" } : extension,
    );
    fresh.routines = fresh.routines.filter(
      ({ schema, name }) =>
        !(schema === "public" && name === "search_bottles") &&
        !(schema === "auth" && name === "jwt"),
    );
    const comparison = compareSnapshots(committed, fresh, () => report([["failed", absent]]));
    const found = new Map(comparison.differences.map((entry) => [entry.area, entry]));
    const names = (text: string): unknown =>
      expect.arrayContaining([expect.stringContaining(text)]);
    expect(comparison.outcome).toBe("compared");
    expect(found.get("versions")?.removed.first).toEqual(["extension vector 0.8.2"]);
    expect(found.get("versions")?.added.first).toEqual(["extension vector 9.9.9"]);
    expect(found.get("rules")?.removed.first).toEqual(names("public.search_bottles"));
    expect(found.get("inventory")?.removed.first).toEqual(names("auth.jwt"));
    expect(found.get("snapshot")?.removed.first).toEqual(names("routines auth jwt"));
    expect(found.get("manifest")?.added.first).toEqual(["db.0"]);
  });

  const none = { differences: [], incomplete: [] };

  test("does not run the comparison after a failed start", async () => {
    const run = vi.fn(() => Promise.reject(new Error("no")));
    expect(await comparisonOf(false, run)).toEqual({ outcome: "start-failed", ...none });
    expect(run).not.toHaveBeenCalled();
  });

  test("run as the workflow runs it, writes that the fixture did not start", () => {
    const dir = mkdtempSync(join(tmpdir(), "nightwell-drift-"));
    try {
      const file = join(dir, "result.json");
      // An empty PATH directory, so that no npm or docker is started.
      const { status } = spawnSync(
        process.execPath,
        ["scripts/dev/drift-probe.ts", file, "start-failed"],
        { env: { ...process.env, PATH: dir }, timeout: 60_000 },
      );
      expect(status).toBe(0);
      expect(readResult(readFileSync(file, "utf8"))).toMatchObject({
        outcome: "start-failed",
        ...none,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("logs a comparison that fails, and reports it as failed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const error = new Error("no");
    expect(await comparisonOf(true, () => Promise.reject(error))).toEqual({
      outcome: "compare-failed",
      ...none,
    });
    expect(log.mock.calls).toEqual([[error]]);
    log.mockRestore();
  });

  test("gives what the comparison found", async () => {
    const found = { outcome: "compared", ...none } as const;
    expect(await comparisonOf(true, () => Promise.resolve(found))).toBe(found);
  });
});

describe("the workflow", () => {
  const source = readFileSync(".github/workflows/drift-watch.yml", "utf8");
  const workflow = parse(source) as {
    permissions: object;
    jobs: Record<
      "probe" | "report",
      {
        permissions: object;
        "cache-mode"?: string;
        steps: {
          id?: string;
          name?: string;
          run?: string;
          env?: Record<string, string>;
          "continue-on-error"?: boolean;
        }[];
      }
    >;
  };

  test("gives the probe no permission and no token, and the report only issues", () => {
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.probe.permissions).toEqual({});
    expect(workflow.jobs.report.permissions).toEqual({ issues: "write" });
    expect(source).not.toMatch(/\$\{\{[^}]*\bsecrets\b/);
    expect(JSON.stringify(workflow.jobs.probe)).not.toContain("github.token");
    expect(workflow.jobs.probe["cache-mode"]).toBe("none");
  });

  test("tells the comparison whether the fixture started", () => {
    const step = workflow.jobs.probe.steps.find(
      ({ name }) => name === "Compare it with the committed snapshot",
    );
    expect(step?.run).toBe('node scripts/dev/drift-probe.ts drift-result.json "$STARTED"');
    expect(step?.env?.["STARTED"]).toBe(
      "${{ steps.start.outcome == 'success' && 'started' || 'start-failed' }}",
    );
    // Without this a failed start would end the job before the comparison writes its result.
    const start = workflow.jobs.probe.steps.find(({ id }) => id === "start");
    expect(start?.["continue-on-error"]).toBe(true);
  });
});
