import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { scanProject, type Scan } from "../../src/codescan/scan.ts";
import { joinCode, type CodeOptions } from "../../src/engine/code.ts";
import { loadCodePack } from "../../src/engine/pack.ts";
import { InputFormatError } from "../../src/model/errors.ts";
import type { AnalysisConfig } from "../../src/model/config.ts";
import type { AuditReport } from "../../src/model/report.ts";
import type { Matcher, Rule, RulePack } from "../../src/model/rule.ts";
import { loadRulePack } from "../../src/index.ts";
import { NO_DIGEST } from "./build.ts";

const codePack = loadCodePack().code;
const JS = "@supabase/supabase-js";
const DB = `import { createClient } from "${JS}";
export const db = createClient(process.env.URL, process.env.KEY);
`;
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "nightwell-code-"));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
const scan = (files: Record<string, string>): Promise<Scan> =>
  scanProject({ root: tree(files), pack: codePack, ignore: [] });

const rule = (id: string, match: Matcher, extra: Partial<Rule> = {}): Rule => ({
  id,
  title: "t",
  area: "database",
  category: "sdk-call",
  severity: "needs-replacement",
  tie_kind: "open-source-service",
  status: "stable",
  since: "0.1.0",
  verified: "2026-12-02",
  component: { name: "c", licence: "l" },
  rationale: "r",
  resolution: "s",
  message: "{subject} uses {matched}",
  sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
  match,
  ...extra,
});
const packOf = (...rules: Rule[]): RulePack =>
  ({
    manifest: { pack_version: "0.1.0", changelog: [] },
    rules,
    digest: NO_DIGEST,
    external: [],
  }) as unknown as RulePack;

const EMPTY = { rules: [], findings: [] } as unknown as AuditReport;
const options: CodeOptions = { inline: true, refuses: () => false };
const join_ = (facts: Scan, pack: RulePack, extra: Partial<CodeOptions> = {}) =>
  joinCode(EMPTY, pack, facts, { ...options, ...extra });
const found = async (facts: Scan, ...rules: Rule[]): Promise<string[]> =>
  (await join_(facts, packOf(...rules))).report.findings.map(
    (one) => `${one.rule_id} ${one.confidence} ${one.subject.name}`,
  );

const CALLS = `${DB}await db.from("cellars").select("*");
await db.auth.signInWithOAuth({ provider: "github" });
await db.storage.from("labels").upload("a", body);
`;

describe("matchers", () => {
  test("sdk-factory takes the package and the factory's name", async () => {
    const facts = await scan({ "a.ts": DB });
    const made_ = (pkg: string) =>
      rule("code.client.made", {
        "sdk-factory": { package: { glob: pkg }, name: { glob: "create*" } },
      });
    expect(await found(facts, made_(JS))).toEqual(["code.client.made certain createClient"]);
    expect(await found(facts, made_("other"))).toEqual([]);
  });

  test("sdk-call takes the whole member path, or a last part of any name", async () => {
    const facts = await scan({ "a.ts": CALLS });
    const names = async (path: string): Promise<string[]> =>
      (await found(facts, rule("code.sdk.call", { "sdk-call": path }))).map((line) =>
        line.slice("code.sdk.call certain ".length),
      );
    expect(await names("auth.signInWithOAuth")).toEqual(["client.auth.signInWithOAuth"]);
    expect(await names("auth.*")).toEqual(["client.auth.signInWithOAuth"]);
    expect(await names("auth")).toEqual([]);
    expect(await names("from")).toEqual([]);
    expect(await names("from.select")).toEqual(['client.from("cellars").select']);
    expect(await names("storage.from.upload")).toEqual(['client.storage.from("labels").upload']);
  });

  test("a `*` between names stands for one or more members", async () => {
    const facts = await scan({ "a.ts": `${DB}db.a.b.c.b.c.d();\n` });
    const count = async (path: string): Promise<number> =>
      (await found(facts, rule("code.sdk.call", { "sdk-call": path }))).length;
    for (const path of ["a.*.d", "a.*.c.d", "a.*.b.*.d", "a.*.b.c.*", "a.b.*.b.c.d"]) {
      expect(await count(path), path).toBe(1);
    }
    for (const path of ["a.*.a", "a.*.d.*", "a.b.c.b.*.c.d", "a.*.c.*.d.c", "a.*.e.*.d"]) {
      expect(await count(path), path).toBe(0);
    }
  });

  // R10: each run of names is placed once. Trying every placing of 15 among 31 would not end.
  test("a `*` pattern over the longest chain ends quickly", async () => {
    const facts = await scan({ "a.ts": `${DB}db.a${".b".repeat(31)}();\n` });
    expect(facts.calls.map((call) => call.segments.length)).toEqual([32]);
    const count = async (path: string): Promise<number> =>
      (await found(facts, rule("code.sdk.call", { "sdk-call": path }))).length;
    const started = performance.now();
    expect(await count(`a.${"*.b.".repeat(15)}b`)).toBe(1);
    expect(await count(`a.${"*.b.".repeat(15)}*.c`)).toBe(0);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("sdk-argument takes a position or an option key, by value or by presence", async () => {
    const facts = await scan({ "a.ts": CALLS });
    const count = async (match: Matcher): Promise<number> =>
      (await found(facts, rule("code.sdk.arg", match))).length;
    expect(await count({ "sdk-argument": { position: 1, value: { glob: "cell*" } } })).toBe(1);
    // The upload and the factory.
    expect(await count({ "sdk-argument": { position: 2, present: true } })).toBe(2);
    expect(await count({ "sdk-argument": { key: "provider", value: { glob: "github" } } })).toBe(1);
    expect(await count({ "sdk-argument": { key: "provider", value: { glob: "gitlab" } } })).toBe(0);
    expect(await count({ "sdk-argument": { key: "redirectTo", present: true } })).toBe(0);
  });

  test("combines with all, any and not", async () => {
    const facts = await scan({ "a.ts": CALLS });
    const match: Matcher = {
      all: [
        { any: [{ "sdk-call": "auth.*" }, { "sdk-call": "from.*" }] },
        { not: { "sdk-argument": { key: "provider", present: true } } },
      ],
    };
    expect(await found(facts, rule("code.sdk.both", match))).toEqual([
      'code.sdk.both certain client.from("cellars").select',
    ]);
  });
});

test("an abort that arrives during the last stretch of matching ends the join", async () => {
  const facts = await scan({ "a.ts": `${DB}await db.from("cellars").select("*");` });
  const abort = new AbortController();
  setImmediate(() => {
    abort.abort(new Error("stop matching"));
  });
  const check = () => {
    abort.signal.throwIfAborted();
  };
  await expect(join_(facts, packOf(), { check })).rejects.toThrow("stop matching");
});

const FROM = rule("code.sdk.from", { "sdk-call": "from.*" });

describe("a run that is stopped while matching", () => {
  const calls = `${DB}${'db.from("a").select();\n'.repeat(5)}`;
  const stop = new Error("stop");

  test("ends on the check that throws, and asks no further", async () => {
    const facts = await scan({ "a.ts": calls });
    let asked = 0;
    const check = (): void => {
      if (++asked === 3) throw stop;
    };
    await expect(join_(facts, packOf(FROM), { check })).rejects.toBe(stop);
    expect(asked).toBe(3);
  });

  test("sees an abort that arrives between two calls", async () => {
    const facts = await scan({ "a.ts": calls });
    const controller = new AbortController();
    let asked = 0;
    const check = (): void => {
      if (++asked === 2) {
        setImmediate(() => {
          controller.abort();
        });
        const until = performance.now() + 100;
        while (performance.now() < until);
      }
      if (controller.signal.aborted) throw stop;
    };
    await expect(join_(facts, packOf(FROM), { check })).rejects.toBe(stop);
    expect(asked).toBe(3);
  });
});

describe("what a finding says", () => {
  test("keeps the confidence of the call, capped by the rule's", async () => {
    const facts = await scan({
      "a.ts": `${DB}await db.from("a").select();`,
      "b.ts": `import type { SupabaseClient } from "${JS}";
export const f = (db: SupabaseClient) => db.from("b").select();`,
      "c.ts": `export const f = (supabase) => supabase.from("c").select();`,
    });
    expect((await found(facts, FROM)).sort()).toEqual([
      'code.sdk.from certain client.from("a").select',
      'code.sdk.from possible client.from("c").select',
      'code.sdk.from probable client.from("b").select',
    ]);
    const capped = (await found(facts, { ...FROM, confidence: "probable" })).sort();
    expect(capped.map((line) => line.split(" ")[1])).toEqual(["possible", "probable", "probable"]);
  });

  test("locates the call and names it without an argument it should not show", async () => {
    const facts = await scan({
      "a.ts": `${DB}export async function load() {
  await db.auth.getUser("canary");
}`,
    });
    const { report } = await join_(facts, packOf(rule("code.sdk.auth", { "sdk-call": "auth.*" })));
    expect(report.findings[0]).toMatchObject({
      subject: { kind: "code-call", name: "client.auth.getUser", parent: "a.ts", schema: null },
      location: { input: "code", file: "a.ts", line: 4, column: 9, symbol: "load" },
      evidence: { fact_source: "data-flow", matched: "client.auth.getUser", path: [] },
    });
    expect(report.rules.map((one) => one.id)).toEqual(["code.sdk.auth"]);
    expect(JSON.stringify(report)).not.toContain("canary");
  });

  test("numbers equal calls of one symbol, and ids survive moved and reformatted lines", async () => {
    const one = `db.from("a").select();`;
    const ids = async (source: string): Promise<string[]> =>
      (await join_(await scan({ "a.ts": source }), packOf(FROM))).report.findings
        .map((each) => each.id)
        .sort();
    const before = await ids(`${DB}function f() {\n  ${one}\n  ${one}\n}`);
    expect(new Set(before).size).toBe(2);
    const after = await ids(
      `${DB}\n\n// moved\nfunction f() {\n  db\n    .from( "a" )\n    .select();\n\n  ${one}\n}`,
    );
    expect(after).toEqual(before);
    expect(await ids(`${DB}function g() {\n  ${one}\n  ${one}\n}`)).not.toEqual(before);
  });

  test("leaves out a rule the configuration turns off, and marks what it suppresses", async () => {
    const facts = await scan({ "a.ts": `${DB}db.from("a").select();` });
    const config = (value: object): AnalysisConfig =>
      ({ config: { schema_version: 1, ...value }, today: "2026-12-11" }) as AnalysisConfig;
    const off = await join_(facts, packOf(FROM), {
      config: config({ rules_off: [{ rule: FROM.id, reason: "r" }] }),
    });
    expect(off.report.findings).toEqual([]);
    const id = (await join_(facts, packOf(FROM))).report.findings[0]?.id;
    const suppressed = await join_(facts, packOf(FROM), {
      config: config({ suppressions: [{ id, reason: "accepted" }] }),
    });
    expect(suppressed.report.findings[0]?.suppression).toEqual({
      reason: "accepted",
      expires: null,
      expired: false,
    });
  });
});

describe("the inline directive", () => {
  const source = (directive: string): Record<string, string> => ({
    "a.ts": `${DB}// ${directive}\ndb.from("a").select();`,
  });
  const run = async (directive: string, extra: Partial<CodeOptions> = {}) => {
    const { report, notes, ignored } = await join_(
      await scan(source(directive)),
      packOf(FROM, rule("code.sdk.other", { "sdk-call": "rpc" })),
      extra,
    );
    return { suppression: report.findings[0]?.suppression, notes, ignored };
  };
  const NEXT = "nightwell-ignore-next-line";
  const inline = { reason: "kept", expires: null, expired: false, by: "inline" };

  test("suppresses a finding of the next line, by one of several ids", async () => {
    expect(await run(`${NEXT} code.sdk.from -- kept`)).toEqual({
      suppression: inline,
      notes: [],
      ignored: 0,
    });
    expect((await run(`${NEXT} code.sdk.other, code.sdk.from -- kept`)).suppression).toEqual(
      inline,
    );
  });

  test.each([
    ["no reason", "code.sdk.from", "no-reason"],
    ["a blank reason", "code.sdk.from -- ", "no-reason"],
    ["an unknown id", "code.sdk.from, code.no.such -- kept", "unknown-rule"],
    ["no id", "-- kept", "unknown-rule"],
    ["a rule that did not match", "code.sdk.other -- kept", "unused"],
  ])("keeps the finding and says why for %s", async (_, rest, why) => {
    expect(await run(`${NEXT} ${rest}`)).toEqual({
      suppression: undefined,
      notes: [{ file: "a.ts", line: 3, why }],
      ignored: 0,
    });
  });

  test("does not take a reason that may not be shown", async () => {
    const result = await run(`${NEXT} code.sdk.from -- kept`, { refuses: () => true });
    expect([result.suppression, result.notes[0]?.why]).toEqual([undefined, "no-reason"]);
  });

  test("is ignored and counted when turned off", async () => {
    expect(await run(`${NEXT} code.sdk.from -- kept`, { inline: false })).toEqual({
      suppression: undefined,
      notes: [],
      ignored: 1,
    });
  });

  test("gives way to a suppression of the configuration that applies", async () => {
    const facts = await scan(source(`${NEXT} code.sdk.from -- kept`));
    const id = (await join_(facts, packOf(FROM))).report.findings[0]?.id as string;
    const config = {
      config: { schema_version: 1, suppressions: [{ id, reason: "from the file" }] },
      today: "2026-12-11",
    } as unknown as AnalysisConfig;
    const result = await join_(facts, packOf(FROM), { config });
    expect(result.report.findings[0]?.suppression?.reason).toBe("from the file");
    expect(result.notes).toEqual([]);
  });
});

describe("the loader", () => {
  const external = (extra: object): (() => RulePack) => {
    const dir = tree({
      "manifest.yaml": JSON.stringify({
        schema_version: 1,
        name: "team-rules",
        pack_version: "1.0.0",
        pack_format_version: 1,
        files: ["team.yaml"],
      }),
      "team.yaml": JSON.stringify({
        schema_version: 1,
        family: "auth",
        rules: [{ ...rule("code.team.one", { "sdk-call": "rpc" }), ...extra }],
      }),
    });
    return () => loadRulePack({ external: dir });
  };

  test("takes a code rule of an external pack", () => {
    expect(external({})().rules.map((one) => one.id)).toContain("code.team.one");
  });

  test.each([
    ["a database matcher in a code rule", { match: { "calls-routine": { glob: "a" } } }],
    ["a code matcher in a database rule", { id: "db.team.one" }],
    ["a matcher of either in a configuration rule", { id: "config.team.one" }],
    ["applies_when on a code rule", { applies_when: { "sdk-call": "rpc" } }],
    ["a `*` as the first part", { match: { "sdk-call": "*.x" } }],
    ["a `*` that is not a whole part", { match: { "sdk-call": "auth.x*" } }],
    ["a member path over the limit", { match: { "sdk-call": "a".repeat(201) } }],
  ])("refuses %s", (_, extra) => {
    expect(external(extra)).toThrow(InputFormatError);
  });
});
