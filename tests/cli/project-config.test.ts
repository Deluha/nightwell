import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { describe, expect, test, vi } from "vitest";
import { parseReport, parseSnapshot } from "../../src/index.ts";
import type { AuditReport, Finding } from "../../src/index.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { MAX_CONFIG_FINDINGS } from "../../src/engine/project-config.ts";
import { keepFromPack, pseudonymize } from "../../src/engine/pseudonymize.ts";
import { MAX_FILE_BYTES } from "../../src/codescan/walk.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { SNAPSHOT_VARIANTS } from "../snapshots/paths.ts";
import { capture, tempDir } from "./harness.ts";

const SNAPSHOT = resolve(SNAPSHOT_VARIANTS[17].snapshot);
const HOOK_RULE = "db.auth.hook-function";
const WINDOWS = process.platform === "win32";

// Each test runs whole audits, which slow CI runners take seconds over.
vi.setConfig({ testTimeout: 30_000 });

function project(files: Record<string, string>): string {
  const root = tempDir();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

async function audit(cwd: string, ...args: string[]): Promise<AuditReport> {
  const result = await capture(["audit", "--format", "json", "--allow-gaps", ...args], { cwd });
  expect(result.code).toBe(0);
  return parseReport(result.out);
}

const ofInput = (report: AuditReport): Finding[] =>
  report.findings.filter((finding) => finding.location.input === "project-config");

const shown = (report: AuditReport): string[] =>
  ofInput(report)
    .map((finding) => `${finding.rule_id} ${finding.evidence.matched} ${finding.confidence}`)
    .sort();

const fixtureForm = (file: string): string => readFileSync(`fixture/${file}`, "utf8");
const FORMS = {
  "config.json": fixtureForm("config-forms/config.json"),
  "config.jsonc": fixtureForm("supabase/config.jsonc"),
  "config.toml": fixtureForm("config-forms/config.toml"),
};
type Form = keyof typeof FORMS;
const NAMES = Object.keys(FORMS) as Form[];

const forms = (names: readonly Form[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [`supabase/${name}`, FORMS[name]]));

describe("the three forms of the configuration", () => {
  test("give equal keys, statuses and uses", async () => {
    const results = await Promise.all(
      NAMES.map((name) => audit(project(forms([name])), "--snapshot", SNAPSHOT)),
    );
    const [first] = results;
    expect(shown(first as AuditReport)).toContain(
      "config.storage.bucket storage.buckets.labels certain",
    );
    for (const report of results) {
      expect(shown(report)).toEqual(shown(first as AuditReport));
      expect(report.inputs["project-config"]).toBe("scanned");
      expect(report.exposed_schemas).toEqual((first as AuditReport).exposed_schemas);
    }
  });

  const combinations = Array.from({ length: 8 }, (_, mask) =>
    NAMES.filter((_name, i) => (mask & (1 << i)) !== 0),
  );
  test.each(combinations.map((names) => [names.join(" ") || "none", names] as const))(
    "precedence: %s",
    async (_label, names) => {
      const report = await audit(project(forms(names)));
      const both = names.includes("config.json") && names.includes("config.jsonc");
      const read = both ? undefined : (names.find((name) => name !== "config.toml") ?? names[0]);
      expect([...new Set(ofInput(report).map((finding) => finding.location))].length > 0).toBe(
        read !== undefined,
      );
      for (const finding of ofInput(report)) {
        expect(finding.location).toMatchObject({ file: `supabase/${String(read)}` });
      }
      const status = names.length === 0 ? "not-provided" : both ? "incomplete" : "scanned";
      expect(report.inputs["project-config"]).toBe(status);
    },
  );

  test("a JSON form that does not parse is a gap, never a fall back to TOML", async () => {
    const report = await audit(
      project({ "supabase/config.json": "{", "supabase/config.toml": FORMS["config.toml"] }),
    );
    expect(ofInput(report)).toEqual([]);
    expect(report.inputs["project-config"]).toBe("incomplete");
  });

  test("a gap exits 4, and 0 with --allow-gaps", async () => {
    const cwd = project({ "supabase/config.toml": "[api" });
    expect((await capture(["audit"], { cwd })).code).toBe(4);
    expect((await capture(["audit", "--allow-gaps"], { cwd })).code).toBe(0);
  });

  test("findings keep their ids when a file is reformatted and its tables are reordered", async () => {
    const first = await audit(
      project({
        "supabase/config.toml": "[functions.a]\nx = 1\n[storage.buckets.b]\npublic = false\n",
      }),
    );
    const second = await audit(
      project({
        "supabase/config.toml":
          "# moved\n\nstorage = { buckets = { b = {} } }\n\n[functions.a]\nx   =   2\n",
      }),
    );
    const ids = (report: AuditReport) =>
      ofInput(report)
        .map((finding) => finding.id)
        .sort();
    expect(ids(second)).toEqual(ids(first));
    expect(ids(first)).toHaveLength(2);
  });

  test("remote overrides are matched, and keys that may not be shown are one finding", async () => {
    const report = await audit(
      project({
        "supabase/config.toml":
          '[remotes.staging.functions.a]\n[functions."a b"]\n[functions."c d"]\n',
      }),
    );
    expect(shown(report)).toEqual([
      "config.functions.settings functions.? certain",
      "config.functions.settings remotes.staging.functions.a certain",
    ]);
  });

  test("a suppression by configuration works", async () => {
    const files = { "supabase/config.toml": "[functions.a]\n" };
    const [finding] = ofInput(await audit(project(files)));
    const report = await audit(
      project({
        ...files,
        "nightwell.config.json": JSON.stringify({
          schema_version: 1,
          suppressions: [{ id: finding?.id, reason: "accepted" }],
        }),
      }),
    );
    expect(ofInput(report).map((one) => one.suppression !== undefined)).toEqual([true]);
  });
});

const toml = (hook: string): Record<string, string> => ({
  "supabase/config.toml": `[auth.hook.custom_access_token]\n${hook}\n`,
});
const uri = (path: string): string => `uri = "pg-functions://postgres/${path}"`;
const TARGET = uri("public/custom_access_token_hook");

const hookFindings = (report: AuditReport): Finding[] =>
  report.findings.filter((finding) => finding.rule_id === HOOK_RULE);
const certain = (report: AuditReport): string[] =>
  hookFindings(report)
    .filter((finding) => finding.confidence === "certain")
    .map((finding) => `${finding.subject.schema ?? ""}.${finding.subject.name}`);

/** The primary snapshot with a further grant to the hook role, on another overload or another name. */
function withGrant(name: string, signature: string): string {
  const snapshot = parseSnapshot(readFileSync(SNAPSHOT, "utf8"));
  const grant = snapshot.grants.find(
    (one) => one.grantee === "supabase_auth_admin" && one.name === "custom_access_token_hook",
  );
  if (grant === undefined) throw new Error("the snapshot has no grant to copy");
  snapshot.grants.push({ ...grant, name, signature });
  const file = join(tempDir(), "snapshot.json");
  writeFileSync(file, canonicalJson(snapshot));
  return file;
}

describe("a declared Auth hook", () => {
  test("enabled, it raises the finding of its function to certain and changes nothing else", async () => {
    const without = await audit(project({}), "--snapshot", SNAPSHOT);
    const report = await audit(project(toml(`enabled = true\n${TARGET}`)), "--snapshot", SNAPSHOT);
    expect(certain(without)).toEqual([]);
    expect(certain(report)).toEqual(["public.custom_access_token_hook"]);
    const database = (one: AuditReport) =>
      one.findings.filter((finding) => finding.location.input === "database");
    expect(database(report).map((finding) => finding.id)).toEqual(
      database(without).map((finding) => finding.id),
    );
    const changed = database(report).filter(
      (finding, i) => finding.confidence !== database(without)[i]?.confidence,
    );
    expect(changed.map((finding) => finding.rule_id)).toEqual([HOOK_RULE]);
  });

  test.each([
    ["disabled", `enabled = false\n${TARGET}`],
    ["no enabled", TARGET],
    ["env()", 'enabled = true\nuri = "env(HOOK_URI)"'],
    ["HTTP", 'enabled = true\nuri = "https://hooks.example/public/custom_access_token_hook"'],
    ["another schema", `enabled = true\n${uri("private/custom_access_token_hook")}`],
    ["another function", `enabled = true\n${uri("public/other_hook")}`],
    ["another case", `enabled = true\n${uri("public/Custom_access_token_hook")}`],
    ["a longer path", `enabled = true\n${uri("public/custom_access_token_hook/x")}`],
  ])("%s raises nothing", async (_label, hook) => {
    const report = await audit(project(toml(hook)), "--snapshot", SNAPSHOT);
    expect(certain(report)).toEqual([]);
  });

  test("without enabled, its own finding is probable", async () => {
    const hooks = async (text: string): Promise<string[]> =>
      shown(await audit(project(toml(text)))).filter((line) => line.startsWith("config.auth."));
    expect(await hooks(TARGET)).toEqual([expect.stringMatching(/ probable$/)]);
    expect(await hooks(`enabled = true\n${TARGET}`)).toEqual([expect.stringMatching(/ certain$/)]);
  });

  test("raises every overload, and a name with capitals as written", async () => {
    const overloads = await audit(
      project(toml(`enabled = true\n${TARGET}`)),
      "--snapshot",
      withGrant("custom_access_token_hook", "text"),
    );
    expect(certain(overloads)).toHaveLength(2);
    const capitals = await audit(
      project(toml(`enabled = true\n${uri("public/My Hook")}`)),
      "--snapshot",
      withGrant("My Hook", "jsonb"),
    );
    expect(certain(capitals)).toEqual(["public.My Hook"]);
  });

  test("raises nothing when two configuration files were read", async () => {
    const one = toml(`enabled = true\n${TARGET}`)["supabase/config.toml"] ?? "";
    const report = await audit(
      project({ "a/supabase/config.toml": one, "b/supabase/config.toml": one }),
      "--snapshot",
      SNAPSHOT,
    );
    expect(certain(report)).toEqual([]);
    expect(ofInput(report)).toHaveLength(2);
  });

  test("raises nothing with a pseudonymised snapshot", async () => {
    const snapshot = parseSnapshot(readFileSync(SNAPSHOT, "utf8"));
    const file = join(tempDir(), "snapshot.json");
    const key = new Uint8Array(32).fill(7);
    writeFileSync(file, canonicalJson(pseudonymize(snapshot, keepFromPack(loadRulePack()), key)));
    const report = await audit(project(toml(`enabled = true\n${TARGET}`)), "--snapshot", file);
    expect(certain(report)).toEqual([]);
  });
});

describe("the exposed schemas", () => {
  const listed = { "supabase/config.toml": '[api]\nschemas = ["public", "app"]\n' };
  const source = async (files: Record<string, string>, ...args: string[]) =>
    (await audit(project(files), "--snapshot", SNAPSHOT, ...args)).exposed_schemas;

  test("the flag and the tool's configuration beat the project's configuration", async () => {
    expect(await source(listed)).toMatchObject({
      source: "project-config",
      values: ["public", "app"],
    });
    expect(await source(listed, "--exposed-schemas", "public")).toMatchObject({ source: "flag" });
    const own = { schema_version: 1, exposed_schemas: ["public"] };
    expect(await source({ ...listed, "nightwell.config.json": JSON.stringify(own) })).toMatchObject(
      { source: "config" },
    );
  });

  test("the database setting beats the project's configuration", async () => {
    const snapshot = parseSnapshot(readFileSync(SNAPSHOT, "utf8"));
    snapshot.database_settings.push({
      name: "pgrst.db_schemas",
      database: null,
      value: { tokens: [{ t: "kept-string", v: "public" }] },
    });
    const file = join(tempDir(), "snapshot.json");
    writeFileSync(file, canonicalJson(snapshot));
    const report = await audit(project(listed), "--snapshot", file);
    expect(report.exposed_schemas).toEqual({ source: "setting", values: ["public"] });
  });

  test("a list with an entry that may not be shown is not used, and is not shown", async () => {
    const planted = canary("platform-secret-key");
    const cwd = project({ "supabase/config.toml": `[api]\nschemas = ["public", "${planted}"]\n` });
    const result = await capture(["audit", "--format", "json", "--snapshot", SNAPSHOT], { cwd });
    expect(parseReport(result.out).exposed_schemas?.source).not.toBe("project-config");
    expect(result.out + result.err).not.toContain(planted);
  });

  test.each([
    ["no list", '[api]\nschemas = "public"\n'],
    ["a reference", '[api]\nschemas = ["public", "env(SCHEMA)"]\n'],
    ["a number", "[api]\nschemas = [1]\n"],
  ])("%s falls through", async (_label, text) => {
    const found = await source({ "supabase/config.toml": text });
    expect(found?.source).not.toBe("project-config");
  });
});

function canary(id: string): string {
  const planted = JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as {
    canaries: { id: string; value: string }[];
  };
  const found = planted.canaries.find((one) => one.id === id);
  if (found === undefined) throw new Error(`no canary ${id}`);
  return found.value;
}

describe("no value of a configuration is shown", () => {
  const key = canary("platform-secret-key");
  const SECRETS = ["CANARYSECRET0001", "CANARY_ENV_NAME", "canarypassword02", "canarytable03", key];
  const body = [
    "[auth.hook.custom_access_token]",
    "enabled = true",
    'uri = "pg-functions://postgres/public/canarytable03"',
    'secrets = "v1,whsec_CANARYSECRET0001"',
    "[auth.hook.send_sms]",
    'uri = "https://user:canarypassword02@hooks.example/x"',
    'secrets = "env(CANARY_ENV_NAME)"',
    "[api]",
    'schemas = ["env(CANARY_ENV_NAME)"]',
    "[canarytable03]",
    'x = "CANARYSECRET0001"',
    `[functions.${key}]`,
    `[storage.buckets.${key}]`,
  ].join("\n");

  test.each([
    ["success", "config.toml", body],
    ["a TOML parse failure", "config.toml", `${body}\nbroken = CANARYSECRET0001`],
    ["a JSON parse failure", "config.json", '{"a": "CANARYSECRET0001" canarypassword02}'],
    ["a root that is no table", "config.json", '"CANARYSECRET0001"'],
  ])("on %s", async (_label, name, text) => {
    const cwd = project({ [`supabase/${name}`]: text });
    for (const format of ["json", "terminal"]) {
      const result = await capture(["audit", "--format", format, "--verbose"], { cwd });
      for (const secret of SECRETS) expect(result.out + result.err).not.toContain(secret);
    }
  });
});

describe("function directories", () => {
  const found = async (files: Record<string, string>): Promise<string[]> =>
    (await audit(project(files))).findings
      .filter((finding) => finding.rule_id === "code.edge.function")
      .map((finding) => `${finding.subject.name} ${finding.subject.parent ?? ""}`)
      .sort();

  test("one finding for each directory with a source file, at its entry file", async () => {
    expect(
      await found({
        "supabase/functions/a/first.ts": "a();",
        "supabase/functions/a/index.ts": "a();",
        "apps/x/supabase/functions/b/lib/deep.ts": "a();",
        "supabase/functions/.dot/index.ts": "a();",
        "supabase/functions/_shared/cors.ts": "a();",
        "supabase/functions/lone.ts": "a();",
        "supabase/functions/empty/readme.txt": "a",
        "supabase/functions/skipped/index.ts": "a();",
        ".gitignore": "supabase/functions/skipped/\n",
      }),
    ).toEqual([
      "? supabase/functions/.dot/index.ts",
      "a supabase/functions/a/index.ts",
      "b apps/x/supabase/functions/b/lib/deep.ts",
    ]);
  });
});

test("an external pack's own config-key and project-path rules work", async () => {
  const rule = (id: string, match: unknown) => ({
    id,
    title: "Team rule",
    area: "auth",
    category: "project-config",
    severity: "needs-replacement",
    tie_kind: "open-source-service",
    status: "stable",
    since: "1.0.0",
    verified: "2026-12-02",
    component: { name: "c", licence: "l" },
    rationale: "r",
    resolution: "s",
    message: "{subject} is listed by the team",
    sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
    match,
  });
  const pack = project({
    "manifest.yaml": JSON.stringify({
      schema_version: 1,
      name: "team-rules",
      pack_version: "1.0.0",
      pack_format_version: 1,
      files: ["team.yaml"],
    }),
    "team.yaml": JSON.stringify({
      schema_version: 1,
      family: "team",
      rules: [
        rule("config.team.key", { "config-key": "team.*" }),
        rule("code.team.directory", { "project-path": { glob: "supabase/functions/*" } }),
      ],
    }),
  });
  const cwd = project({
    "supabase/config.toml": "[team.a]\n",
    "supabase/functions/f/index.ts": "a();",
  });
  const report = await audit(cwd, "--rules", pack);
  const team = report.findings.filter((finding) => finding.rule_id.includes(".team."));
  expect(team.map((finding) => finding.subject.name).sort()).toEqual(["f", "team.a"]);
});

describe("a suppression of a config rule that matches nothing", () => {
  const config = JSON.stringify({
    schema_version: 1,
    suppressions: [
      {
        rule: "config.functions.settings",
        object: {
          kind: "config-key",
          schema: null,
          name: "functions.absent",
          signature: null,
          parent: "supabase/config.toml",
        },
        reason: "kept",
      },
    ],
  });
  const warning = "suppression 0 (rule config.functions.settings) matches no finding.";
  const run = (files: Record<string, string>) =>
    capture(["audit", "--format", "json", "--allow-gaps"], {
      cwd: project({ "nightwell.config.json": config, ...files }),
    });

  test("is warned about when the project configuration was scanned", async () => {
    const result = await run({ "supabase/config.toml": "[functions.present]\n" });
    expect(parseReport(result.out).inputs["project-config"]).toBe("scanned");
    expect(result.err).toContain(warning);
  });

  test("is not judged when there is no configuration file", async () => {
    const result = await run({ "app.ts": "export {};\n" });
    expect(parseReport(result.out).inputs["project-config"]).toBe("not-provided");
    expect(result.err).not.toContain("matches no finding");
  });
});

const configGaps = (report: AuditReport): string[] =>
  report.coverage
    .filter((entry) => entry.query === "project-config")
    .map((entry) => `${entry.status} ${entry.detail ?? ""}`);

/** The report of a run that must end with a gap: exit 4, and 0 with --allow-gaps. */
async function incomplete(cwd: string): Promise<AuditReport> {
  const result = await capture(["audit", "--format", "json"], { cwd });
  expect(result.code).toBe(4);
  const report = parseReport(result.out);
  expect(report.inputs["project-config"]).toBe("incomplete");
  return report;
}

describe("a configuration file that is not read", () => {
  const UNREAD = "partial a configuration file is not read: supabase/config.toml";
  const beside = { "src/a.ts": "a();", "supabase/migrations/1.sql": "select 1;" };
  function linked(files: Record<string, string>): string {
    const root = project({ ...files, "elsewhere.toml": "[functions.a]\n" });
    mkdirSync(join(root, "supabase"), { recursive: true });
    symlinkSync(join(root, "elsewhere.toml"), join(root, "supabase/config.toml"));
    return root;
  }

  test.skipIf(WINDOWS)("because it is a link, with no listed file under it", async () => {
    const report = await incomplete(linked({ "src/a.ts": "a();" }));
    expect(configGaps(report)).toEqual([UNREAD]);
    expect(ofInput(report)).toEqual([]);
  });

  test.skipIf(WINDOWS).each([
    ["other files", beside],
    ["a function directory", { "supabase/functions/f/index.ts": "a();" }],
  ])("because it is a link, beside %s", async (_label, files) => {
    const report = await incomplete(linked(files));
    expect(configGaps(report)).toEqual([UNREAD]);
    expect(report.code?.links_skipped).toBe(1);
  });

  test.skipIf(WINDOWS)("leaves no gap when the link is ignored", async () => {
    const report = await audit(linked({ ...beside, ".gitignore": "supabase/config.toml\n" }));
    expect(report.inputs["project-config"]).toBe("not-provided");
    expect(configGaps(report)).toEqual([]);
  });

  test.skipIf(WINDOWS)("because it is a FIFO", async () => {
    const root = project({ "src/a.ts": "a();" });
    mkdirSync(join(root, "supabase"));
    execFileSync("mkfifo", [join(root, "supabase/config.toml")]);
    expect(configGaps(await incomplete(root))).toEqual([UNREAD]);
  });

  test.skipIf(WINDOWS)("because it is a link to nothing", async () => {
    const root = project({ "src/a.ts": "a();" });
    mkdirSync(join(root, "supabase"));
    symlinkSync(join(root, "absent.toml"), join(root, "supabase/config.toml"));
    expect(configGaps(await incomplete(root))).toEqual([UNREAD]);
  });

  test.skipIf(WINDOWS)("because both JSON forms are links", async () => {
    const root = project({ "src/a.ts": "a();", "elsewhere.json": "{}" });
    mkdirSync(join(root, "supabase"));
    for (const name of ["config.json", "config.jsonc"]) {
      symlinkSync(join(root, "elsewhere.json"), join(root, "supabase", name));
    }
    expect(configGaps(await incomplete(root))).toEqual([
      "parse-failed not read, two JSON forms of the configuration: supabase",
    ]);
  });

  test("because it is over the size limit", async () => {
    const report = await incomplete(
      project({ "supabase/config.toml": "#".repeat(MAX_FILE_BYTES + 1) }),
    );
    expect(configGaps(report)).toEqual([UNREAD]);
  });

  test("because it is not valid UTF-8", async () => {
    const root = project({ "supabase/config.toml": "" });
    writeFileSync(
      join(root, "supabase/config.toml"),
      Buffer.from('[functions.a]\nx = "\xff"\n', "latin1"),
    );
    const report = await incomplete(root);
    expect(configGaps(report)).toEqual([
      "parse-failed not read, it is not valid UTF-8: supabase/config.toml",
    ]);
    expect(ofInput(report)).toEqual([]);
  });
});

test("a configuration file alone is no code", async () => {
  const report = await audit(project({ "supabase/config.toml": "[functions.a]\n" }));
  expect(report.inputs).toMatchObject({ code: "not-provided", "project-config": "scanned" });
  expect(report.code).toBeNull();
});

describe("the cap of configuration findings", () => {
  const functions = (count: number): string =>
    Array.from({ length: count }, (_, i) => `[functions.f${i}]\n`).join("");
  const HALF = MAX_CONFIG_FINDINGS / 2;

  test("is not a gap when it is just reached", async () => {
    const report = await audit(project({ "supabase/config.toml": functions(MAX_CONFIG_FINDINGS) }));
    expect(ofInput(report)).toHaveLength(MAX_CONFIG_FINDINGS);
    expect(report.inputs["project-config"]).toBe("scanned");
  });

  test("counts over all files and keeps the first in file order", async () => {
    const suppression = {
      rule: "config.functions.settings",
      object: {
        kind: "config-key",
        schema: null,
        name: "functions.absent",
        signature: null,
        parent: "a/supabase/config.toml",
      },
      reason: "kept",
    };
    const cwd = project({
      "a/supabase/config.toml": functions(HALF + 1),
      "b/supabase/config.toml": functions(HALF),
      "nightwell.config.json": JSON.stringify({ schema_version: 1, suppressions: [suppression] }),
    });
    const report = await incomplete(cwd);
    const kept = ofInput(report).map((finding) => finding.subject.parent);
    expect(kept).toHaveLength(MAX_CONFIG_FINDINGS);
    expect(kept.filter((file) => file === "a/supabase/config.toml")).toHaveLength(HALF + 1);
    expect(configGaps(report)).toEqual([
      `limit-exceeded more than ${MAX_CONFIG_FINDINGS} findings of one configuration rule; the rest are left out`,
    ]);
    // A finding that was left out could be the one a suppression names.
    const result = await capture(["audit", "--allow-gaps"], { cwd });
    expect(result.err).not.toContain("matches no finding");
  });
});
