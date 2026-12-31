import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { urlFor } from "../proofs/live.ts";
import { EXIT_GAPS, EXIT_GATE, EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { parseBaseline } from "../../src/model/parse.ts";
import { validateDocument } from "../../src/model/validate.ts";
import * as publicApi from "../../src/index.ts";
import { STATEMENTS } from "../../src/report/wording.ts";
import type { CheckDocument } from "../../src/model/baseline.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";
import { sarifRun } from "../report/sarif-shape.ts";
import { capture, completeSnapshot, partialSnapshot, tempDir } from "./harness.ts";

const APP = resolve("fixture/app");
const SNAPSHOT = resolve(SNAPSHOT_PATH);
const BASELINE = "nightwell.baseline.json";

// Built from parts, so that no line of this file reads as a call of the client.
const PACKAGE = ["@supabase", "supabase-js"].join("/");
const NEW_CALL = `import { createClient } from "${PACKAGE}";
const client = createClient("http://localhost", "k");
export const read = () => client.from("added_table").select("id");
`;

function project(): string {
  const dir = tempDir();
  cpSync(APP, dir, { recursive: true });
  return dir;
}

const check = (cwd: string, ...args: string[]) => capture(["check", ...args], { cwd });

async function compared(cwd: string, ...args: string[]) {
  const result = await check(cwd, ...args, "--format", "json");
  const document = JSON.parse(result.out) as CheckDocument;
  expect(validateDocument("check", document)).toEqual([]);
  return { ...result, document };
}

// The fixture declares a Dart package to leave its code input incomplete; without it, it is complete.
function completeProject(): string {
  const dir = project();
  rmSync(join(dir, "mobile"), { recursive: true });
  return dir;
}

const addCall = (dir: string): void => {
  writeFileSync(join(dir, "web", "added.ts"), NEW_CALL);
};

describe("check over the fixture's code and snapshot", { timeout: 120_000 }, () => {
  const full = ["--snapshot", SNAPSHOT, "--allow-gaps"];

  test("update then check passes; a new call fails; removing it is resolved", async () => {
    const dir = completeProject();
    const made = await check(dir, ...full, "--update-baseline");
    expect(made.code).toBe(EXIT_OK);
    expect(made.out).toContain("There was no baseline");
    expect(made.err).toContain(`wrote "${BASELINE}"`);
    const bytes = readFileSync(join(dir, BASELINE), "utf8");
    expect(parseBaseline(bytes).findings.length).toBeGreaterThan(0);

    const passed = await check(dir, ...full);
    expect(passed.code).toBe(EXIT_OK);
    expect(passed.out).toContain("nightwell check: PASS");
    await check(dir, ...full, "--update-baseline");
    expect(readFileSync(join(dir, BASELINE), "utf8")).toBe(bytes);

    addCall(dir);
    const failed = await compared(dir, ...full);
    expect(failed.code).toBe(EXIT_GATE);
    expect(failed.document.failing).toEqual(["new"]);
    expect(failed.document.new.map((one) => one.location.input)).toContain("code");
    const text = await check(dir, ...full);
    expect(text.out).toContain("New ties");
    expect(text.out).not.toContain("violation");
    expect((await check(dir, ...full, "--fail-on", "needs-redesign")).code).toBe(EXIT_OK);

    await check(dir, ...full, "--update-baseline");
    rmSync(join(dir, "web", "added.ts"));
    const resolved = await compared(dir, ...full);
    expect(resolved.code).toBe(EXIT_OK);
    expect(resolved.document.resolved.length).toBeGreaterThan(0);
  });

  test("a tie gone from an incomplete input is not called resolved", async () => {
    const dir = project();
    addCall(dir);
    await check(dir, ...full, "--update-baseline");
    rmSync(join(dir, "web", "added.ts"));
    const result = await compared(dir, ...full);
    expect(result.code).toBe(EXIT_OK);
    expect(result.document.resolved).toEqual([]);
    expect(result.document.not_compared.map((one) => one.reason)).toContain("input-incomplete");
  });

  test("code alone against a full baseline compares no database entry, and keeps them", async () => {
    const dir = project();
    await check(dir, ...full, "--update-baseline");
    const before = parseBaseline(readFileSync(join(dir, BASELINE), "utf8"));
    const result = await compared(dir, "--allow-gaps");
    expect(result.code).toBe(EXIT_OK);
    expect(result.document.inputs.database.current).toBe("not-scanned");
    expect(result.document.not_compared.map((one) => one.reason)).toContain("input-not-scanned");

    const updated = await check(dir, "--update-baseline", "--allow-gaps");
    expect(updated.err).toContain("the database input was not scanned");
    const after = parseBaseline(readFileSync(join(dir, BASELINE), "utf8"));
    const database = (list: typeof before.findings) =>
      list.filter((one) => one.input === "database");
    expect(database(after.findings)).toEqual(database(before.findings));
  });

  test("an input the baseline never scanned is said loudly", async () => {
    const dir = project();
    await check(dir, "--update-baseline", "--allow-gaps");
    const result = await check(dir, ...full);
    expect(result.code).toBe(EXIT_OK);
    expect(result.out).toContain("WARNING: the baseline does not cover the database input");
  });

  test("a first tie of the configuration is compared, and no warning says otherwise", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    await check(dir, "--update-baseline", "--allow-gaps");
    mkdirSync(join(dir, "supabase"));
    const hook = 'uri = "pg-functions://postgres/public/custom_access_token_hook"';
    writeFileSync(
      join(dir, "supabase", "config.toml"),
      `[auth.hook.custom_access_token]\nenabled = true\n${hook}\n`,
    );
    const result = await check(dir, "--allow-gaps");
    expect(result.code).toBe(EXIT_GATE);
    expect(result.out).toContain("project-config: scanned now, not-scanned in the baseline");
    expect(result.out).not.toContain("does not cover");
  });

  test("the directory argument and --baseline name where to read", async () => {
    const dir = project();
    const cwd = tempDir();
    await check(cwd, dir, "--update-baseline", "--allow-gaps");
    expect(existsSync(join(dir, BASELINE))).toBe(true);
    const other = [dir, "--baseline", "other.json", "--allow-gaps"];
    await check(cwd, ...other, "--update-baseline");
    expect(existsSync(join(cwd, "other.json"))).toBe(true);
    expect((await check(cwd, ...other)).code).toBe(EXIT_OK);
  });

  test("the configuration sets the threshold and lists stale entries", async () => {
    const dir = project();
    const suppressions = [{ id: "0123456789abcdef", reason: "gone" }];
    const config = { schema_version: 1, format: "html", suppressions };
    const write = (gate: object): void => {
      writeFileSync(join(dir, "nightwell.config.json"), JSON.stringify({ ...config, ...gate }));
    };
    write({ gate: { fail_on: "needs-redesign" } });
    await check(dir, "--snapshot", SNAPSHOT, "--update-baseline", "--allow-gaps");
    addCall(dir);
    const lenient = await compared(dir, ...full);
    expect(lenient.document).toMatchObject({ fail_on: "needs-redesign", result: "pass" });
    expect(lenient.document.stale_suppressions).toEqual(["suppression 0 (id 0123456789abcdef)"]);
    expect((await check(dir, ...full, "--fail-on", "needs-replacement")).code).toBe(EXIT_GATE);
    write({});
    expect((await check(dir, ...full)).code).toBe(EXIT_GATE);
    // The configuration's format does not choose this command's form.
    expect((await check(dir, ...full)).out).toContain("nightwell check: FAIL");
  });
});

describe("check's default form", { timeout: 60_000 }, () => {
  test("is the terminal one, also piped and with --out", async () => {
    const dir = completeProject();
    const full = ["--snapshot", SNAPSHOT, "--allow-gaps"];
    await check(dir, ...full, "--update-baseline");
    expect((await check(dir, ...full)).out).toContain("nightwell check: PASS");
    const out = join(dir, "result.txt");
    await check(dir, ...full, "--out", out);
    expect(readFileSync(out, "utf8")).toContain("nightwell check: PASS");
  });
});

describe("check's errors and gaps", { timeout: 60_000 }, () => {
  test("a missing baseline is a usage error that says how to make one", async () => {
    const result = await check(tempDir());
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.out).toBe("");
    expect(result.err).toContain("nightwell check --update-baseline");
  });

  test("a baseline that cannot be read is refused without its text", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, BASELINE), JSON.stringify({ "\u001b[2Jx": 1 }));
    for (const args of [[], ["--update-baseline"]]) {
      const result = await check(dir, ...args);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain("The gate baseline does not match its schema.");
      expect(result.err).not.toContain("\u001b");
      expect(result.err).not.toContain("nightwell snapshot");
    }
  });

  test("the flags are refused where they do not fit", async () => {
    const password = `pw${randomBytes(9).toString("hex")}`;
    const dir = tempDir();
    for (const args of [
      ["--fail-on", "high"],
      ["--format", "html"],
      ["--baseline", ""],
      ["--baseline", urlFor("nw_canary_user", password)],
      ["a", "b"],
      [""],
      ["missing"],
    ]) {
      const result = await check(dir, ...args);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).not.toContain(password);
    }
    expect((await capture(["audit", "--update-baseline"])).code).toBe(EXIT_USAGE);
  });

  test("an incomplete input is not recorded unless allowed, and gates over gaps", async () => {
    const dir = project();
    const partial = join(tempDir(), "partial.json");
    writeFileSync(partial, canonicalJson(partialSnapshot()));
    const gaps = ["--snapshot", partial];
    const refused = await check(dir, ...gaps, "--update-baseline");
    expect(refused.code).toBe(EXIT_GAPS);
    expect(existsSync(join(dir, BASELINE))).toBe(false);
    expect((await check(dir, ...gaps, "--update-baseline", "--allow-gaps")).code).toBe(EXIT_OK);
    expect((await check(dir, ...gaps)).code).toBe(EXIT_GAPS);
    expect((await check(dir, ...gaps, "--allow-gaps")).code).toBe(EXIT_OK);
    addCall(dir);
    expect((await check(dir, ...gaps)).code).toBe(EXIT_GATE);
  });
});

/** A directory with one call of the client, whose code input is complete. */
function small(dir = tempDir()): string {
  mkdirSync(join(dir, "web"), { recursive: true });
  addCall(dir);
  return dir;
}

const read = (dir: string): string => readFileSync(join(dir, BASELINE), "utf8");

describe("where check reads and writes", { timeout: 60_000 }, () => {
  test("--out never names the baseline, however it is spelled", async () => {
    const dir = small();
    await check(dir, "--update-baseline");
    const bytes = read(dir);
    const elsewhere = tempDir();
    symlinkSync(dir, join(elsewhere, "linked"));
    linkSync(join(dir, BASELINE), join(dir, "same.json"));
    for (const out of [
      BASELINE,
      `./web/../${BASELINE}`,
      join(dir, BASELINE),
      join(elsewhere, "linked", BASELINE),
      "Nightwell.Baseline.json",
      "same.json",
    ]) {
      for (const flags of [
        [],
        ["--force"],
        ["--update-baseline"],
        ["--update-baseline", "--force"],
      ]) {
        // The snapshot is not there: the refusal comes before anything is scanned.
        const result = await check(dir, "--out", out, ...flags, "--snapshot", "absent.json");
        expect(result.code).toBe(EXIT_USAGE);
        expect(result.err).toContain("The flag --out names the gate baseline.");
        expect(read(dir)).toBe(bytes);
      }
    }
    const fresh = small();
    const none = await check(fresh, "--update-baseline", "--out", BASELINE);
    expect(none.code).toBe(EXIT_USAGE);
    expect(existsSync(join(fresh, BASELINE))).toBe(false);
  });

  test("directories that differ by letter case are two directories", async () => {
    const dir = small();
    mkdirSync(join(dir, "d"));
    // On a file system that ignores case the two are one, and there is nothing to tell apart.
    if (existsSync(join(dir, "D"))) return;
    mkdirSync(join(dir, "D"));
    const flags = ["--baseline", "d/x.json", "--out", join(dir, "D", "x.json")];
    expect((await check(dir, ...flags, "--update-baseline")).code).toBe(EXIT_OK);
  });

  test("an --out with no directory is refused before the baseline is written", async () => {
    const dir = small();
    writeFileSync(join(dir, "plain"), "");
    for (const parent of ["nodir", "plain"]) {
      const out = join(dir, parent, "x.json");
      const result = await check(dir, "--update-baseline", "--out", out);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain("cannot be created");
      expect(existsSync(join(dir, BASELINE))).toBe(false);
    }
  });

  test("packages under one configuration file have a baseline each", async () => {
    const root = tempDir();
    writeFileSync(join(root, "nightwell.config.json"), JSON.stringify({ schema_version: 1 }));
    small(join(root, "a"));
    small(join(root, "b"));
    const shared = ["--config", "nightwell.config.json"];
    expect((await check(root, "a", ...shared, "--update-baseline")).code).toBe(EXIT_OK);
    expect(existsSync(join(root, "a", BASELINE))).toBe(true);
    expect(existsSync(join(root, BASELINE))).toBe(false);
    expect((await check(root, "b", ...shared)).code).toBe(EXIT_USAGE);
  });

  test("a file that is no baseline is left as it is, and no deletion is advised", async () => {
    const dir = small();
    writeFileSync(join(dir, "package.json"), "{}");
    for (const flags of [[], ["--update-baseline"]]) {
      const result = await check(dir, "--baseline", "package.json", ...flags);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain("Nothing was changed.");
      expect(result.err).toContain("name another file with --baseline");
      expect(result.err).not.toContain("delete");
      expect(readFileSync(join(dir, "package.json"), "utf8")).toBe("{}");
    }
  });

  test("a baseline that could not be read back is not written", async () => {
    const dir = small();
    const analyze: typeof publicApi.analyze = (...args) => {
      const report = publicApi.analyze(...args);
      const [first] = publicApi.analyze(...args).findings;
      return first === undefined
        ? report
        : { ...report, findings: [{ ...first, id: "no id" }, ...report.findings] };
    };
    const snapshot = join(tempDir(), "snapshot.json");
    writeFileSync(snapshot, readFileSync(SNAPSHOT, "utf8"));
    const result = await capture(["check", "--update-baseline", "--snapshot", snapshot], {
      cwd: dir,
      api: { analyze },
    });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("cannot be recorded as a gate baseline, so nothing was written");
    expect(result.err).toContain("/findings/");
    expect(existsSync(join(dir, BASELINE))).toBe(false);
  });
});

describe("what an update says", { timeout: 60_000 }, () => {
  const complete = (): string => {
    const path = join(tempDir(), "snapshot.json");
    writeFileSync(path, canonicalJson(completeSnapshot()));
    return path;
  };
  const statements = ["", ...STATEMENTS, ""];
  // The directory is in no repository.
  const unlisted =
    "Skipped files are not listed: git cannot list the tracked files of this directory.";

  test("the first run, as text and as JSON", async () => {
    const dir = small();
    const text = await check(dir, "--update-baseline");
    rmSync(join(dir, BASELINE));
    const json = await compared(dir, "--update-baseline");
    const [client, query] = json.document.new.map((one) => one.id);
    expect(json.code).toBe(EXIT_OK);
    expect(json.document).toMatchObject({
      result: "updated",
      failing: [],
      baseline: null,
      inputs: {
        database: { baseline: "not-scanned", current: "not-scanned" },
        code: { baseline: "not-scanned", current: "scanned" },
        "project-config": { baseline: "not-scanned", current: "not-scanned" },
      },
      new: [{ rule_id: "code.client.create" }, { rule_id: "code.data.query" }],
      raised: [],
      pack_changed: [],
      unchanged: [],
      suppressed: [],
      resolved: [],
      not_compared: [],
    });
    expect(text.out).toBe(
      [
        "There was no baseline; what the scan found is recorded in a new one.",
        "database: not-scanned now",
        "code: scanned now",
        "project-config: not-scanned now",
        unlisted,
        "",
        "New ties (2)",
        `  replacement  code.client.create  ${client}  createClient in web/added.ts (web/added.ts:2)`,
        `  replacement  code.data.query  ${query}  client.from("added_table").select in web/added.ts (web/added.ts:3)`,
        "",
        "Unchanged: 0. Suppressed and not in the baseline: 0.",
        "Findings of experimental rules, which never fail: 0.",
        `Rule pack: ${publicApi.loadRulePack().manifest.pack_version}`,
        ...statements,
      ].join("\n"),
    );
  });

  test("an input the baseline did not cover, as text and as JSON", async () => {
    const dir = small();
    await check(dir, "--update-baseline");
    const before = read(dir);
    const flags = ["--snapshot", complete(), "--update-baseline"];
    const text = await check(dir, ...flags);
    writeFileSync(join(dir, BASELINE), before);
    const json = await compared(dir, ...flags);
    expect(json.document).toMatchObject({
      result: "updated",
      failing: [],
      baseline: { tool_version: json.document.tool.version },
      inputs: {
        database: { baseline: "not-scanned", current: "scanned" },
        code: { baseline: "scanned", current: "scanned" },
      },
      new: [],
      unchanged: [{ rule_id: "code.client.create" }, { rule_id: "code.data.query" }],
    });
    expect(text.out).toBe(
      [
        "Changes against the previous baseline",
        "database: scanned now, not-scanned in the baseline",
        "The previous baseline did not cover the database input; the baseline covers it from now on.",
        "code: scanned now, scanned in the baseline",
        "project-config: not-scanned now, not-scanned in the baseline",
        unlisted,
        "",
        "Unchanged: 2. Suppressed and not in the baseline: 0.",
        "Findings of experimental rules, which never fail: 0.",
        `Rule pack: ${publicApi.loadRulePack().manifest.pack_version}`,
        ...statements,
      ].join("\n"),
    );
  });

  test("an incomplete input keeps what it did not find, and says so", async () => {
    const dir = small();
    await check(dir, "--update-baseline");
    writeFileSync(join(dir, "web", "added.ts"), `${NEW_CALL}}}} {{{\n`);
    const partial = await check(dir, "--update-baseline", "--allow-gaps");
    expect(partial.code).toBe(EXIT_OK);
    expect(partial.err).toContain("entries kept that this scan did not find: 2.");
    addCall(dir);
    const full = await compared(dir);
    expect(full.code).toBe(EXIT_OK);
    expect(full.document.new).toEqual([]);
    expect(full.document.unchanged).toHaveLength(2);
  });

  test("accepted gaps are not advised again", async () => {
    const dir = small();
    writeFileSync(join(dir, "web", "broken.ts"), "}}} {{{\n");
    const accepted = await check(dir, "--update-baseline", "--allow-gaps");
    expect(accepted.err).toContain("coverage is incomplete");
    expect(accepted.err).not.toContain("Use --allow-gaps");
    expect((await check(dir)).err).toContain("Use --allow-gaps to accept it.");
  });

  test("the help says what the baseline stores and what exit code 0 means", async () => {
    const help = (await check(tempDir(), "--help")).out;
    expect(help).toContain("the names of the exposed schemas");
    expect(help).toContain("in the scanned");
    expect(help).not.toContain("whatever the findings");
    expect(help).toContain("Do not exit 4 for incomplete coverage");
    expect(help).toContain("newly leaves unread or adds as a");
    expect(help).toContain("an added coverage gap");
    expect((await capture(["--help"])).out).toContain("check: no tie that fails");
  });
});

describe("the forms of check, audit and render for CI", { timeout: 120_000 }, () => {
  const full = ["--snapshot", SNAPSHOT, "--allow-gaps"];

  test("write SARIF and annotations, with the exit code unchanged", async () => {
    const dir = completeProject();
    await check(dir, ...full, "--update-baseline");
    addCall(dir);
    const sarif = await check(dir, ...full, "--format", "sarif");
    expect(sarif.code).toBe(EXIT_GATE);
    const states = sarifRun(sarif.out).results.map((one) => one.baselineState);
    expect(states).toContain("new");
    expect(states).toContain("unchanged");

    const noted = await check(dir, ...full, "--format", "annotations");
    expect(noted.code).toBe(EXIT_GATE);
    expect(noted.out).toContain("::notice file=web/added.ts,line=");
    expect(noted.out).toMatch(/\nnightwell check fail, annotations \d+\.\n$/);

    const audit = await capture(["audit", ...full, "--format", "sarif"], { cwd: dir });
    expect(sarifRun(audit.out).results.every((one) => one.baselineState === undefined)).toBe(true);
    const saved = join(dir, "report.json");
    const report = await capture(["audit", ...full, "--out", saved], { cwd: dir });
    expect(report.code).toBe(EXIT_OK);
    const again = await capture(["render", saved, "--format", "sarif"], { cwd: dir });
    expect(again.out).toBe(audit.out);
  });

  test.each([
    ["audit", "annotations"],
    ["check", "markdown"],
    ["check", "sarif,annotations"],
  ])("%s takes no --format %s", async (command, format) => {
    expect((await capture([command, "--format", format])).code).toBe(EXIT_USAGE);
  });
});
