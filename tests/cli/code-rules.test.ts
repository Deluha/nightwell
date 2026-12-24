import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseReport } from "../../src/index.ts";
import { capture, tempDir, type Captured } from "./harness.ts";

const rule = (id: string, match: object): object => ({
  id,
  title: `Rule ${id}`,
  area: "database",
  category: "sdk-call",
  severity: "needs-replacement",
  tie_kind: "open-source-service",
  status: "stable",
  since: "1.0.0",
  verified: "2026-12-02",
  component: { name: "c", licence: "l" },
  rationale: "r",
  resolution: "s",
  message: "{subject} uses {matched}",
  sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
  match,
});

const DB = `import { createClient } from "@supabase/supabase-js";
const db = createClient(process.env.URL, process.env.KEY);
`;

function project(files: Record<string, string>): string {
  const root = tempDir();
  const all = {
    "pack/manifest.yaml": JSON.stringify({
      schema_version: 1,
      name: "team-rules",
      pack_version: "1.0.0",
      pack_format_version: 1,
      files: ["team.yaml"],
    }),
    "pack/team.yaml": JSON.stringify({
      schema_version: 1,
      family: "auth",
      rules: [
        rule("code.team.from", { "sdk-call": "from.*" }),
        rule("code.team.auth", { "sdk-call": "auth.*" }),
        rule("code.team.realtime", { "sdk-call": "realtime.*" }),
      ],
    }),
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
/** The findings of the project's own rules; the built-in code rules report beside them. */
const team = (report: string) =>
  parseReport(report).findings.filter((one) => one.rule_id.startsWith("code.team."));
const audit = (cwd: string, ...extra: string[]): Promise<Captured> =>
  capture(["audit", "--rules", join(cwd, "pack"), ...extra], { cwd });

describe("audit with code rules", () => {
  test("follows a workspace package to what `require` gives, its declaration not being built", async () => {
    const cwd = project({
      "packages/db/package.json": JSON.stringify({
        name: "@team/db",
        exports: { types: "./types/server.d.ts", require: "./lib/server.js" },
      }),
      "packages/db/lib/server.js": DB.replace("const db", "export const db"),
      "a.ts": `import { db } from "@team/db";\nawait db.from("cellars").select();\n`,
    });
    const result = await audit(cwd, "--format", "json");
    expect(result.code, result.err).toBe(0);
    expect(team(result.out).map((one) => [one.rule_id, one.confidence])).toEqual([
      ["code.team.from", "certain"],
    ]);
  });

  // R9: only a method the pack names as taking a project object's name keeps its argument.
  test("shows no other argument in the JSON report, the terminal report or the notes", async () => {
    const cwd = project({
      "a.ts": `${DB}await db.auth.getUser("canary-token-one");
db.realtime.setAuth("canary-token-two");
await db.auth.admin.unknownMethod("canary-token-three");
await db.from("cellars").eq("secret", "canary-token-four");
`,
    });
    const asJson = await audit(cwd, "--format", "json");
    const asText = await audit(cwd, "--format", "terminal", "--verbose");
    for (const result of [asJson, asText]) {
      expect(result.code, result.err).toBe(0);
      expect(result.out + result.err).not.toContain("canary");
    }
    expect(
      team(asJson.out)
        .map((one) => one.subject.name)
        .sort(),
    ).toEqual([
      "client.auth.admin.unknownMethod",
      "client.auth.getUser",
      'client.from("cellars").eq',
      "client.realtime.setAuth",
    ]);
    expect(asText.out).toContain("client.auth.getUser at a.ts:3:");
    expect(asText.out).toContain(
      "The database was not scanned, so only ties found in the project's",
    );
    expect(asText.out).toContain("Counted findings: 7 certain, 0 probable");
    expect(asText.out).toContain("Ties by area");
  });

  // R9: the matcher reads more of an argument than is shown; none of that text reaches a report.
  test("shows nothing of a multi-line argument that a rule matched on", async () => {
    const cwd = project({
      "a.ts": `${DB}await db.from("a").select(\`id,\n  canary_marker(\n    name\n  )\`);\n`,
    });
    const asJson = await audit(cwd, "--format", "json");
    const asText = await audit(cwd, "--format", "terminal", "--verbose");
    for (const result of [asJson, asText]) {
      expect(result.code, result.err).toBe(0);
      expect(result.out + result.err).not.toContain("canary");
    }
    expect(parseReport(asJson.out).findings.map((one) => one.rule_id)).toContain(
      "code.data.embedded-select",
    );
  });

  test("a run past its deadline ends as timed out, with no report", async () => {
    const cwd = project({ "a.ts": `${DB}db.from("a").select();` });
    const result = await audit(cwd, "--format", "json", "--timeout", "0.001");
    expect(result.code, result.err).toBe(3);
    expect(result.err).toContain("did not finish before its deadline");
    expect(result.out).toBe("");
  });

  // A project with no call to match, so only the file scan can end this run.
  test("holds the file scan to the deadline", async () => {
    const cwd = project({ "a.ts": "a();" });
    const result = await audit(cwd, "--timeout", "0.001");
    expect(result.code, result.err).toBe(3);
    expect(result.err).toContain("did not finish before its deadline");
    expect(result.out).toBe("");
  });

  // The client's own creation and 120 calls that each pass their own long literal take far longer than one turn.
  test(
    "ends as cancelled on an abort that arrives while matching",
    { timeout: 60_000 },
    async () => {
      const calls = Array.from(
        { length: 120 },
        (_, i) => `db.from("a").select("${String(i)}${"(".repeat(8000)}");\n`,
      );
      const cwd = project({ "a.ts": `${DB}${calls.join("")}` });
      const controller = new AbortController();
      // The scan's note is written just before matching starts.
      const result = await capture(["audit", "--verbose"], {
        cwd,
        signal: controller.signal,
        onErr: (text) => {
          if (text.includes("code scan done"))
            setTimeout(() => {
              controller.abort();
            }, 0);
        },
      });
      expect(result.code, result.err).toBe(3);
      expect(result.err).toContain("nightwell: The scan was cancelled.\n");
      expect(result.out).toBe("");
    },
  );

  // R9: a name is literal text too, where it is written as a quoted key, a computed member or a target.
  const SECRETS = [
    "postgres://canary@host/db",
    "sb_secret_canary",
    "sb_publishable_canary",
    "eyJcanary.eyJpc3M.sig",
    "https://canary.example/x",
    "password=canary",
  ];

  test("shows no secret as a member, a symbol or a target", async () => {
    const written = SECRETS.map((secret, i) => {
      const text = JSON.stringify(secret);
      return `db.auth[${text}]("x");
const o${i} = { ${text}: () => db.auth.one(), [${text}]: function () { db.auth.two(); } };
class C${i} { ${text}() { db.auth.three(); } field = { ${text}: () => db.auth.four() }; }
o${i}[${text}] = async () => db.auth.five();
db.from(${text}).select();
db.schema("s").rpc(${text});
db.channel(${text}).on("x");`;
    });
    const identifiers = `const sb_secret_canary = () => db.auth.six();
const q = { "sb_secret_canary": () => db.auth.six() };
db.auth.sb_publishable_canary();`;
    const cwd = project({ "a.ts": `${DB}${written.join("\n")}\n${identifiers}` });
    const asJson = await audit(cwd, "--format", "json");
    const asText = await audit(cwd, "--format", "terminal", "--verbose");
    for (const result of [asJson, asText]) {
      expect(result.code, result.err).toBe(0);
      expect(result.out + result.err).not.toContain("canary");
    }
    const { findings } = parseReport(asJson.out);
    expect(findings.map((one) => one.subject.name)).toContain("client.auth.?");
    expect(findings.map((one) => one.location)).toContainEqual(
      expect.objectContaining({ symbol: null }),
    );
    expect(new Set(findings.map((one) => one.id)).size).toBe(findings.length);
    const six = findings.filter((one) => one.subject.name === "client.auth.six");
    expect(six).toHaveLength(2);
  });

  test("keeps the ordinary names of tables, buckets, functions and channels", async () => {
    const names = ["cellars", "room:1", "my bucket", "v1.users", "a/b", "send-mail"];
    const used = names.map((name) => `db.from(${JSON.stringify(name)}).select();`);
    const cwd = project({
      "a.ts": `${DB}${used.join("\n")}\nconst o = { "named": () => db.auth.getUser() };`,
    });
    const findings = team((await audit(cwd, "--format", "json")).out);
    const told = names.map((name) => `client.from(${JSON.stringify(name)}).select`);
    expect(findings.map((one) => one.subject.name).sort()).toEqual(
      ["client.auth.getUser", ...told].sort(),
    );
    expect(findings.map((one) => one.location)).toContainEqual(
      expect.objectContaining({ symbol: "named" }),
    );
  });

  test("lists possible matches apart and leaves them out of the counts", async () => {
    const cwd = project({
      "a.ts": `${DB}db.from("a").select();`,
      "b.ts": `export const f = (supabase) => supabase.from("b").select();`,
    });
    const text = (await audit(cwd, "--format", "terminal", "--verbose")).out;
    const [counted, possible] = text.split("Possible matches, by name and call shape");
    expect(counted).toContain("Counted findings: 3 certain, 0 probable");
    expect(counted).toContain("a.ts:3:");
    expect(counted).not.toContain("b.ts");
    expect(possible).toContain("b.ts:1:");
  });

  const DIRECTED = `${DB}// nightwell-ignore-next-line code.team.from -- kept on purpose
db.from("a").select();
// nightwell-ignore-next-line code.team.from
db.from("b").select();
// nightwell-ignore-next-line code.team.from -- nothing here
db.other();
`;

  test("applies the inline directives, warns, and says which source suppressed", async () => {
    const cwd = project({ "a.ts": DIRECTED });
    const result = await audit(cwd, "--format", "terminal");
    expect(result.out).toContain("1 finding suppressed by inline directives");
    expect(result.err).toContain("a.ts:5 has no reason that can be shown");
    expect(result.err).toContain("a.ts:7 matches no finding");
    const report = parseReport((await audit(cwd, "--format", "json")).out);
    expect(report.findings.map((one) => one.suppression?.by)).toContain("inline");
  });

  test("--no-inline-suppressions ignores them all and says how many", async () => {
    const result = await audit(
      project({ "a.ts": DIRECTED }),
      "--format",
      "json",
      "--no-inline-suppressions",
    );
    expect(result.err).toContain("3 inline directives ignored (--no-inline-suppressions).");
    expect(team(result.out).map((one) => one.suppression)).toEqual([undefined, undefined]);
  });

  // docs/stability.md: the note says a finding counts again only where nothing else covers it.
  test("does not say an expired suppression lets a finding count that a directive covers", async () => {
    const cwd = project({
      "a.ts": `${DB}// nightwell-ignore-next-line code.team.from -- kept on purpose
db.from("a").select();`,
    });
    const [found] = team((await audit(cwd, "--format", "json")).out);
    const suppressions = [{ id: found?.id, reason: "old", expires: "2000-01-01" }];
    writeFileSync(
      join(cwd, "nightwell.config.json"),
      JSON.stringify({ schema_version: 1, suppressions }),
    );
    const result = await audit(cwd, "--format", "json");
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain("expired");
    expect(team(result.out)[0]?.suppression?.by).toBe("inline");
  });

  test("does not report a database suppression as unused when no database was read", async () => {
    const cwd = project({
      "a.ts": `${DB}db.from("a").select();`,
      "nightwell.config.json": JSON.stringify({
        schema_version: 1,
        suppressions: [{ id: "0123456789abcdef", reason: "database finding" }],
      }),
    });
    const result = await audit(cwd, "--format", "json");
    expect(result.err).not.toContain("0123456789abcdef");
  });

  test.skipIf(process.platform === "win32")("encodes hostile names", async () => {
    const cwd = project({
      "\u001b[2J\u202e.ts": `${DB}db.from("\\u001b]8;;x\\u0007\\u202e").select();
// nightwell-ignore-next-line code.no.such -- x
db.from("b").select();`,
    });
    const result = await audit(cwd, "--format", "terminal", "--verbose");
    for (const bad of ["\u001b", "\u202e", "\u0007"]) {
      expect(result.out + result.err).not.toContain(bad);
    }
    expect(result.out).toContain("client.from");
  });
});

// The one key shape a manifest or a lockfile can carry where a version stands: it takes no underscore.
const JWT = "eyJcanary.eyJpc3M.canarysig";
// R9: one example of each of the pack's `key_shapes`.
const KEYS = [JWT, "sb_publishable_canary", "sb_secret_canary"];

const configured = (settings: object): string => JSON.stringify({ schema_version: 1, ...settings });

describe("no key-like text of the project is shown", () => {
  const both = async (cwd: string, ...extra: string[]): Promise<Captured[]> => [
    await audit(cwd, "--format", "json", ...extra),
    await audit(cwd, "--format", "terminal", "--verbose", ...extra),
  ];

  test.each(KEYS)("in the reason of a directive, the finding staying visible: %s", async (key) => {
    const reasons = [key, `rotated (${key}), see notes`, `key=${key};`, `"${key}".`];
    const lines = reasons.map(
      (reason) =>
        `// nightwell-ignore-next-line code.team.from -- ${reason}\ndb.from("a").select();`,
    );
    const cwd = project({ "a.ts": `${DB}${lines.join("\n")}` });
    const [asJson, asText] = await both(cwd);
    for (const result of [asJson, asText]) {
      expect(result?.code, result?.err).toBe(0);
      expect((result?.out ?? "") + (result?.err ?? "")).not.toMatch(/canary/);
      expect(result?.err).toContain("has no reason that can be shown");
    }
    const findings = team(asJson?.out ?? "");
    expect(findings.map((one) => one.suppression)).toEqual(reasons.map(() => undefined));
    expect(asText?.out).toContain("a.ts:4:");
  });

  test.each(KEYS)("as a target, a member or a symbol: %s", async (key) => {
    const text = JSON.stringify(key);
    const cwd = project({
      "a.ts": `${DB}db.from(${text}).select();\ndb.auth[${text}]();\nconst o = { ${text}: () => db.auth.one() };`,
    });
    for (const result of await both(cwd)) {
      expect(result.code, result.err).toBe(0);
      expect(result.out + result.err).not.toMatch(/canary/);
    }
  });

  const unit = (name: string, range: string): string =>
    JSON.stringify({ name, dependencies: { "@supabase/supabase-js": range } });
  const locked = (version: string): string =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: { "": {}, "node_modules/@supabase/supabase-js": { version } },
    });

  test.each<[string, Record<string, string>]>([
    ...KEYS.map((key): [string, Record<string, string>] => [
      `the name of a package, ${key}`,
      { "package.json": unit(key, "^2.0.0") },
    ]),
    ["a version range", { "package.json": unit("app", JWT) }],
    ["the range of an alias", { "package.json": unit("app", `npm:@supabase/supabase-js@${JWT}`) }],
    [
      "a locked version",
      {
        "package.json": unit("app", "^2.0.0"),
        "package-lock.json": locked(`1.0.0-${JWT}`),
      },
    ],
  ])("as %s", async (_, files) => {
    const cwd = project({ "a.ts": `${DB}db.from("a").select();`, ...files });
    const [asJson, asText] = await both(cwd);
    for (const result of [asJson, asText]) {
      expect(result?.code, result?.err).toBe(0);
      expect((result?.out ?? "") + (result?.err ?? "")).not.toMatch(/canary/);
    }
    expect(parseReport(asJson?.out ?? "").code?.units[0]?.sdk_packages).toHaveLength(1);
  });

  const inConfig: [string, (key: string) => object][] = [
    ["the label", (key) => ({ label: `app (${key})` })],
    ["an exposed schema", (key) => ({ exposed_schemas: ["public", key] })],
    [
      "the reason of a rule switched off",
      (key) => ({ rules_off: [{ rule: "code.team.auth", reason: `see:${key}.` }] }),
    ],
    [
      "the reason of a suppression",
      (key) => ({ suppressions: [{ id: "0000000000000000", reason: `(${key})` }] }),
    ],
    ["an unknown key of the file", (key) => ({ [key]: true })],
  ];

  test.each(
    inConfig.flatMap(([where, settings]) =>
      // A JWT holds dots, which no schema name takes.
      KEYS.filter((key) => where !== "an exposed schema" || key !== JWT).map(
        (key): [string, string, object] => [where, key, settings(key)],
      ),
    ),
  )("in the configuration, as %s: %s", async (_, __, settings) => {
    const cwd = project({
      "a.ts": `${DB}db.from("a").select();`,
      "nightwell.config.json": configured(settings),
    });
    for (const result of await both(cwd)) {
      expect(result.code).toBe(2);
      expect(result.out + result.err).not.toMatch(/canary/);
    }
  });
});

// R9: a problem of the configuration file names a key with its pointer escaped, and cuts a long one.
describe("a key of the configuration file that holds a credential", () => {
  const url = "https://u:canary@h/x";
  const key = JSON.stringify(url);
  const nested = `{"schema_version":1,"suppressions":[{"id":"0000000000000000","reason":"r",${key}:1}]}`;

  test.each<[string, string]>([
    ["unknown", `{"schema_version":1,${key}:1}`],
    ["nested", nested],
    ["duplicated", `{"schema_version":1,${key}:1,${key}:2}`],
    ["cut before its host", JSON.stringify({ [`https://u:canary${"p".repeat(80)}@h`]: 1 })],
    ["one slash", JSON.stringify({ "https:/u:canary@h/x": 1 })],
    ["backslashes", JSON.stringify({ "https:\\\\u:canary@h/x": 1 })],
    ["holding a tab", JSON.stringify({ "https://u:canary\tx@h/x": 1 })],
  ])("is not echoed: %s", async (_, text) => {
    const cwd = project({ "a.ts": DB, "nightwell.config.json": text });
    const result = await audit(cwd);
    expect(result.code).toBe(2);
    expect(result.out + result.err).not.toContain("canary");
    expect(result.err).toContain("a problem whose text cannot be shown");
  });
});
