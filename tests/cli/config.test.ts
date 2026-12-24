import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { configWarnings } from "../../src/cli/config.ts";
import { EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import { analyze, loadRulePack, parseReport, type AuditReport } from "../../src/index.ts";
import { MAX_CONFIG_BYTES, type Config } from "../../src/model/config.ts";
import { findingId, type Finding, type Subject } from "../../src/model/finding.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { routine } from "../engine/build.ts";
import { capture, completeSnapshot, fakeCollector, tempDir, type Captured } from "./harness.ts";

const RULE = "db.auth.helper-call";
const NOW = () => new Date("2026-12-11T12:00:00Z");
const posix = process.platform !== "win32";

function snapshot() {
  const base = completeSnapshot();
  base.routines = [routine("app", "f", "begin return auth . uid ( ) ; end")];
  return base;
}
const finding = analyze(snapshot(), loadRulePack()).findings[0];
if (finding === undefined) throw new Error("the test snapshot has no finding");

/** A temporary tree: the given files, each relative to the root, and the snapshot at `snap.json`. */
function tree(files: Record<string, string>): string {
  const root = tempDir();
  for (const [path, text] of Object.entries({ "snap.json": canonicalJson(snapshot()), ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const file = (value: object): string => JSON.stringify({ schema_version: 1, ...value });
const audit = (root: string, cwd: string, extra: string[] = []): Promise<Captured> =>
  capture(["audit", "--snapshot", join(root, "snap.json"), "--format", "json", ...extra], {
    cwd,
    now: NOW,
  });
const reportOf = (result: Captured): AuditReport => parseReport(result.out);

describe("discovery", () => {
  test("finds the file in the working directory; the report names its path and digest", async () => {
    const text = file({});
    const root = tree({ "nightwell.config.json": text });
    const result = await audit(root, root);
    expect(result.code).toBe(EXIT_OK);
    expect(reportOf(result).config).toEqual({
      path: "nightwell.config.json",
      digest: `sha256:${createHash("sha256").update(text).digest("hex")}`,
      rules_off: [],
    });
  });

  test("with no file the report holds config null", async () => {
    const root = tree({});
    expect(reportOf(await audit(root, root)).config).toBeNull();
  });

  test("looks upward and stops at the first directory holding .git, and includes it", async () => {
    const root = tree({
      "repo/.git/HEAD": "",
      "repo/nightwell.config.json": file({}),
      "repo/a/b/keep": "",
    });
    const result = await audit(root, join(root, "repo/a/b"));
    expect(reportOf(result).config?.path).toBe("../../nightwell.config.json");
  });

  test("a .git that is a file, as in a worktree, is a root too", async () => {
    const root = tree({
      "repo/.git": "gitdir: elsewhere",
      "repo/nightwell.config.json": file({}),
      "repo/a/keep": "",
    });
    expect(reportOf(await audit(root, join(root, "repo/a"))).config?.path).toBe(
      "../nightwell.config.json",
    );
  });

  test("never looks above the directory holding .git", async () => {
    const root = tree({
      "nightwell.config.json": file({}),
      "repo/.git/HEAD": "",
      "repo/a/keep": "",
    });
    expect(reportOf(await audit(root, join(root, "repo/a"))).config).toBeNull();
    expect(reportOf(await audit(root, join(root, "repo"))).config).toBeNull();
  });

  test("the nearest file wins", async () => {
    const root = tree({
      "repo/.git/HEAD": "",
      "repo/nightwell.config.json": file({ label: "outer" }),
      "repo/a/nightwell.config.json": file({ label: "inner" }),
    });
    expect(reportOf(await audit(root, join(root, "repo/a"))).label).toBe("inner");
  });

  test("with no .git above, only the working directory is looked in", async () => {
    const root = tree({ "nightwell.config.json": file({}), "a/keep": "" });
    expect(reportOf(await audit(root, join(root, "a"))).config).toBeNull();
    expect(reportOf(await audit(root, root)).config).not.toBeNull();
  });

  test("--config names a file and turns discovery off", async () => {
    const root = tree({
      "nightwell.config.json": "not json",
      "other/custom.json": file({ label: "custom" }),
    });
    const result = await audit(root, root, ["--config", "other/custom.json"]);
    expect(result.code).toBe(EXIT_OK);
    expect(reportOf(result)).toMatchObject({
      label: "custom",
      config: { path: "other/custom.json" },
    });
    const absolute = await audit(root, root, ["--config", join(root, "other/custom.json")]);
    expect(reportOf(absolute).config?.path).toBe("other/custom.json");
  });

  test("--config with a missing file is a configuration error", async () => {
    const root = tree({});
    const result = await audit(root, root, ["--config", "missing.json"]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.out).toBe("");
    expect(result.err).toMatch(/^nightwell: The file ".*missing\.json" cannot be read/);
  });

  test.runIf(posix)("a link is not followed", async () => {
    const root = tree({ "real.json": file({}) });
    symlinkSync(join(root, "real.json"), join(root, "nightwell.config.json"));
    const result = await audit(root, root);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("symbolic link");
  });

  test("the flag is for audit only", async () => {
    for (const command of [
      ["snapshot", "--out", "x"],
      ["render", "report.json"],
    ]) {
      const result = await capture([...command, "--config", "c.json"]);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain("The flag --config is not accepted");
    }
  });

  test("a render of a saved report does not look for the file", async () => {
    const root = tree({ "nightwell.config.json": "not json" });
    const clean = tree({});
    const saved = await audit(clean, clean);
    writeFileSync(join(root, "report.json"), saved.out);
    const result = await capture(["render", join(root, "report.json"), "--format", "json"], {
      cwd: root,
    });
    expect(result.code).toBe(EXIT_OK);
  });
});

describe("precedence", () => {
  const settings = { label: "from file", exposed_schemas: ["web"], format: "json" };

  test("the file supplies the label, the exposed schemas and the format", async () => {
    const root = tree({ "nightwell.config.json": file({ ...settings, format: "terminal" }) });
    const result = await capture(["audit", "--snapshot", join(root, "snap.json")], {
      cwd: root,
      now: NOW,
      outIsTty: false,
    });
    expect(result.out).toContain("Nightwell audit");
    expect(result.out).toContain("label: from file");
  });

  test("a flag wins over the file", async () => {
    const root = tree({ "nightwell.config.json": file({ ...settings, format: "terminal" }) });
    const result = await audit(root, root, ["--label", "from flag", "--exposed-schemas", "app"]);
    expect(reportOf(result)).toMatchObject({
      label: "from flag",
      exposed_schemas: { values: ["app"] },
    });
    const fromFile = reportOf(await audit(root, root));
    expect(fromFile).toMatchObject({ label: "from file", exposed_schemas: { values: ["web"] } });
  });
});

describe("a file that is wrong", () => {
  const cases: [string, string][] = [
    ["is not JSON", "{"],
    ["has an unknown key", file({ rules: "elsewhere" })],
    ["names a connection", file({ db: "postgresql://u@h/d" })],
    ["has a label that is a connection string", file({ label: "postgresql://u@h/d" })],
    [
      "has a rules_off reason that is a connection string",
      file({ rules_off: [{ rule: RULE, reason: "postgresql://u@h/d" }] }),
    ],
    [
      "has a suppression reason that is a connection string",
      file({ suppressions: [{ id: finding.id, reason: "postgresql://u@h/d" }] }),
    ],
    [
      "has a rules_off reason with a connection string in prose",
      file({ rules_off: [{ rule: RULE, reason: "see postgresql://u@h/d" }] }),
    ],
    [
      "has a suppression reason with a connection string in prose",
      file({ suppressions: [{ id: finding.id, reason: "see postgresql://u@h/d" }] }),
    ],
    [
      "has a reason with a URL that holds a user name",
      file({ rules_off: [{ rule: RULE, reason: "see https://u@h/x" }] }),
    ],
    ["has a label that is a URL with a user name", file({ label: "https:/u@h" })],
    ["has a label that is a scheme with a user name", file({ label: "postgresql:u@h/d" })],
    [
      "has a reason that is a URL with a user name",
      file({ rules_off: [{ rule: RULE, reason: "https:/u@h" }] }),
    ],
    [
      "has a reason that is a scheme with a user name",
      file({ rules_off: [{ rule: RULE, reason: "postgresql:u@h/d" }] }),
    ],
    [
      "has a reason with a scheme and a user name before a remark",
      file({ rules_off: [{ rule: RULE, reason: "postgresql:u@h/d (prod)" }] }),
    ],
    [
      "has a reason with a scheme and a user name in prose",
      file({ rules_off: [{ rule: RULE, reason: "see postgresql:u@h/d" }] }),
    ],
    [
      "has a reason with a scheme and a user name in brackets",
      file({ rules_off: [{ rule: RULE, reason: "(postgresql:u@h/d)" }] }),
    ],
    [
      "has a reason with a scheme and a user name after a key",
      file({ rules_off: [{ rule: RULE, reason: "db=postgresql:u@h/d" }] }),
    ],
    [
      "has a reason that is a scheme with a host and no user name",
      file({ rules_off: [{ rule: RULE, reason: "postgresql:host/db" }] }),
    ],
    [
      "has a reason that is a scheme with an IPv4 host",
      file({ rules_off: [{ rule: RULE, reason: "postgresql:10.0.0.5" }] }),
    ],
    [
      "has a reason that is a scheme with a four-part version",
      file({ rules_off: [{ rule: RULE, reason: "Postgres:15.4.1.2" }] }),
    ],
    [
      "has a reason that is a scheme with punctuation and no version",
      file({ rules_off: [{ rule: RULE, reason: "postgres::" }] }),
    ],
    [
      "has a reason with a key passphrase pair",
      file({ rules_off: [{ rule: RULE, reason: "host=h sslpassword=x" }] }),
    ],
    [
      "has a reason with a key passphrase parameter",
      file({ rules_off: [{ rule: RULE, reason: "postgresql:host/db?sslpassword=x" }] }),
    ],
    ["has an empty reason", file({ rules_off: [{ rule: RULE, reason: "" }] })],
    [
      "has an impossible date",
      file({ suppressions: [{ id: finding.id, reason: "r", expires: "2026-02-30" }] }),
    ],
    ["is over the size cap", file({ label: "x".repeat(MAX_CONFIG_BYTES) })],
  ];

  // Every other case is refused for holding a connection string, and says so.
  const otherErrors = new Set([
    "is not JSON",
    "has an unknown key",
    "names a connection",
    "has an empty reason",
    "has an impossible date",
    "is over the size cap",
  ]);

  test("every case listed as failing for another reason is a case", () => {
    for (const name of otherErrors) expect(cases.map(([c]) => c)).toContain(name);
  });

  test.each(cases)("a file that %s ends with exit 2 and no scan", async (name, text) => {
    const root = tree({ "nightwell.config.json": text });
    const calls = fakeCollector();
    const result = await capture(["audit"], {
      cwd: root,
      env: { NIGHTWELL_DATABASE_URL: "postgresql://stand-in/db" },
      api: calls.api,
    });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.out).toBe("");
    expect(result.err).toMatch(/^nightwell: /);
    expect(result.err).not.toContain("u@h");
    if (!otherErrors.has(name)) expect(result.err).toMatch(/does not take a connection string/);
    expect(result.err).not.toContain("make a new snapshot");
    expect(calls.calls).toEqual([]);
  });

  test("a label with a connection string in prose is refused, from the file and from the flag", async () => {
    const root = tree({ "nightwell.config.json": file({ label: "prod via postgresql://u@h/d" }) });
    const fromFile = await audit(root, root);
    expect(fromFile.code).toBe(EXIT_USAGE);
    expect(fromFile.err).toContain("nightwell.config.json");
    expect(fromFile.err).toContain(
      "The configuration key label does not take a connection string.",
    );
    const clean = tree({});
    const fromFlag = await audit(clean, clean, ["--label", "prod via postgresql://u@h/d"]);
    expect(fromFlag.code).toBe(EXIT_USAGE);
    expect(fromFlag.err).toContain("The flag --label does not take a connection string.");
    expect(fromFlag.err).not.toContain("u@h");
  });

  test("a label that is a scheme with a user name is refused from the flag", async () => {
    const clean = tree({});
    const result = await audit(clean, clean, ["--label", "postgresql:u@h/d"]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toMatch(/does not take a connection string/);
    expect(result.err).not.toContain("u@h");
  });

  test("two findings that share an id are told apart by their subject when an expiry warns", () => {
    const subject = (schema: string, name: string) => ({
      kind: "table",
      schema,
      name,
      signature: null,
      parent: null,
    });
    // Different tables whose unquoted qualified names are both "a.b.c".
    const firstSubject = subject("a.b", "c") as Subject;
    const secondSubject = subject("a", "b.c") as Subject;
    const first = { id: findingId(RULE, firstSubject), rule_id: RULE, subject: firstSubject };
    expect(findingId(RULE, secondSubject)).not.toBe(first.id);
    // The shared id is forced: only a collision of the hash would give one now.
    const second = { id: first.id, rule_id: RULE, subject: secondSubject };
    const findings = [first, second] as unknown as Finding[];
    const config = {
      schema_version: 1,
      suppressions: [
        { id: first.id, reason: "old", expires: "2026-12-10" },
        { rule: RULE, object: first.subject, reason: "current" },
      ],
    } as unknown as Config;
    const lines = configWarnings(config, findings, "2026-12-11");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("its finding counts again.");
  });

  test.each([
    "Postgres: handled by our own role setup",
    "Upgraded to Postgres:15",
    "Upgraded to Postgres:15.4.",
    "Upgraded to Postgres:15.4.1",
    "see https://example.org?by=a@b.c",
    "mail a@b.c about it",
  ])("a reason that only looks like a connection string is accepted: %s", async (reason) => {
    const root = tree({
      "nightwell.config.json": file({ rules_off: [{ rule: RULE, reason }] }),
    });
    expect((await audit(root, root)).code).toBe(EXIT_OK);
  });

  test("a reason error names the entry and the file", async () => {
    const root = tree({
      "nightwell.config.json": file({
        suppressions: [{ id: finding.id, reason: "see postgresql://u@h/d" }],
      }),
    });
    const result = await audit(root, root);
    expect(result.err).toContain("suppression 0");
    expect(result.err).toContain("nightwell.config.json");
  });

  test("the message names the file and its problems", async () => {
    const root = tree({ "nightwell.config.json": file({ rules: 1 }) });
    const result = await audit(root, root);
    expect(result.err).toContain("nightwell: The configuration file does not match its schema.");
    expect(result.err).toContain('"nightwell.config.json"');
    expect(result.err).toContain('has an unknown property "rules"');
    expect(result.out).toBe("");
  });

  test("an unknown rule is exit 2 before any scan, naming the entry and not the value", async () => {
    const root = tree({
      "nightwell.config.json": file({ rules_off: [{ rule: "db.no.such", reason: "r" }] }),
    });
    const calls = fakeCollector();
    const result = await capture(["audit"], {
      cwd: root,
      env: { NIGHTWELL_DATABASE_URL: "postgresql://stand-in/db" },
      api: calls.api,
    });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("rules_off entry 0");
    expect(result.err).not.toContain("db.no.such");
    expect(calls.calls).toEqual([]);
  });
});

describe("suppressions through the command", () => {
  test("a suppressed finding stays in the report; the exit code does not change", async () => {
    const root = tree({
      "nightwell.config.json": file({ suppressions: [{ id: finding.id, reason: "accepted" }] }),
    });
    const bare = await audit(root, tree({}));
    const result = await audit(root, root);
    expect(result.code).toBe(bare.code);
    expect(result.err).toBe("");
    expect(reportOf(result).findings).toHaveLength(reportOf(bare).findings.length);
    expect(reportOf(result).findings[0]?.suppression).toEqual({
      reason: "accepted",
      expires: null,
      expired: false,
    });
  });

  test("a rule switched off leaves no finding of it", async () => {
    const root = tree({
      "nightwell.config.json": file({ rules_off: [{ rule: RULE, reason: "tracked elsewhere" }] }),
    });
    const report = reportOf(await audit(root, root));
    expect(report.findings.some((entry) => entry.rule_id === RULE)).toBe(false);
    expect(report.config?.rules_off).toEqual([{ id: RULE, reason: "tracked elsewhere" }]);
  });

  test("an expired suppression warns once and the finding counts again", async () => {
    const root = tree({
      "nightwell.config.json": file({
        suppressions: [{ id: finding.id, reason: "accepted", expires: "2026-12-10" }],
      }),
    });
    const result = await audit(root, root);
    expect(result.code).toBe(EXIT_OK);
    expect(result.err).toBe(
      "nightwell: warning: suppression 0 (id " +
        `${finding.id}) expired on 2026-12-10; its finding counts again.\n`,
    );
    expect(reportOf(result).findings[0]?.suppression?.expired).toBe(true);
    const today = await audit(root, root, ["--quiet"]);
    expect(today.err).toBe("");
  });

  test("an expired suppression covered by an unexpired one does not warn that findings count again", async () => {
    const root = tree({
      "nightwell.config.json": file({
        suppressions: [
          { id: finding.id, reason: "old", expires: "2026-12-10" },
          { id: finding.id, reason: "current", expires: "2027-01-01" },
        ],
      }),
    });
    const result = await audit(root, root);
    expect(result.err).not.toContain("count again");
    expect(reportOf(result).findings[0]?.suppression?.expired).toBe(false);
  });

  test("a suppression that matches no finding warns, naming its index and rule", async () => {
    const root = tree({
      "nightwell.config.json": file({
        suppressions: [
          { id: finding.id, reason: "kept" },
          { rule: "db.rest.exposed-routine", object: finding.subject, reason: "stale" },
          { id: "0000000000000000", reason: "stale" },
        ],
      }),
    });
    const result = await audit(root, root);
    expect(result.code).toBe(EXIT_OK);
    expect(result.err).toBe(
      "nightwell: warning: suppression 1 (rule db.rest.exposed-routine) matches no finding.\n" +
        "nightwell: warning: suppression 2 (id 0000000000000000) matches no finding.\n",
    );
    expect((await audit(root, root, ["--quiet"])).err).toBe("");
  });

  test("the terminal summary counts what a suppression leaves out", async () => {
    const root = tree({
      "nightwell.config.json": file({ suppressions: [{ id: finding.id, reason: "accepted" }] }),
    });
    const result = await capture(
      ["audit", "--snapshot", join(root, "snap.json"), "--format", "terminal"],
      { cwd: root, now: NOW },
    );
    expect(result.out).toContain("1 finding suppressed by nightwell.config.json");
    expect(result.out).toContain("Config    nightwell.config.json");
    expect(result.out).not.toContain("app.f");
  });
});
