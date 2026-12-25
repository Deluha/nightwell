// The built-in code rules over small sources: what each matches and what it leaves alone.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { scanProject } from "../../src/codescan/scan.ts";
import { joinCode } from "../../src/engine/code.ts";
import { loadCodePack, loadRulePack } from "../../src/engine/pack.ts";
import type { Finding } from "../../src/model/finding.ts";
import type { AuditReport } from "../../src/model/report.ts";
import type { Matcher, Rule, RulePack } from "../../src/model/rule.ts";

const JS = "@supabase/supabase-js";
const DB = `import { createClient } from "${JS}";
const db = createClient(process.env.URL, process.env.KEY);
`;
const root = mkdtempSync(join(tmpdir(), "nightwell-code-rules-"));
let made = 0;
const pack = loadRulePack();
const codePack = loadCodePack().code;
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function findings(source: string, rules: RulePack = pack): Promise<Finding[]> {
  const dir = join(root, String((made += 1)));
  mkdirSync(dir);
  writeFileSync(join(dir, "a.ts"), source);
  const scan = await scanProject({ root: dir, pack: codePack, ignore: [] });
  const empty = { rules: [], findings: [] } as unknown as AuditReport;
  const options = { inline: true, refuses: () => false };
  return (await joinCode(empty, rules, scan, options)).report.findings;
}
/** The ids of the code rules that fire, without the client's own creation. */
async function fired(statement: string): Promise<string[]> {
  return (await findings(`${DB}${statement}\n`))
    .map((finding) => finding.rule_id)
    .filter((id) => id !== "code.client.create")
    .sort();
}

/** A rule, a statement it matches with what else fires there, and a near miss with what does. */
const CASES: [string, string, string[], string, string[]][] = [
  ["code.data.query", `await db.from("a").select("id");`, [], `await db.from("a");`, []],
  [
    "code.data.embedded-select",
    `await db.from("a").select("id, b(name)");`,
    ["code.data.query"],
    `await db.from("a").select("id, total:price.sum(), count()");`,
    ["code.data.query"],
  ],
  [
    "code.data.filter-string",
    `await db.from("a").select().or("x.eq.1,y.eq.2");`,
    ["code.data.query"],
    `await db.from("a").select().eq("x", "or");`,
    ["code.data.query"],
  ],
  ["code.rpc.call", `await db.rpc("f");`, [], `await db.schema("s");`, []],
  ["code.auth.session", `await db.auth.getSession();`, [], `await db.auth.dispose();`, []],
  [
    "code.auth.sign-in",
    `await db.auth.signUp({ email, password });`,
    [],
    `await db.auth.oauth.listGrants();`,
    [],
  ],
  ["code.auth.mfa", `await db.auth.mfa.enroll({});`, [], `await db.auth.mfa;`, []],
  ["code.auth.admin", `await db.auth.admin.listUsers();`, [], `await db.auth.admin;`, []],
  [
    "code.storage.object",
    `await db.storage.from("b").upload("p", body);`,
    [],
    `await db.storage.from("b");`,
    [],
  ],
  ["code.storage.bucket", `await db.storage.listBuckets();`, [], `await db.storage.vectors();`, []],
  [
    "code.realtime.postgres-changes",
    `db.channel("c").on("postgres_changes", {}, f).subscribe();`,
    [],
    `db.channel("c").on("system", {}, f).subscribe();`,
    [],
  ],
  [
    "code.realtime.broadcast",
    `db.channel("c").send({ type: "broadcast" });`,
    [],
    `db.channel("c").subscribe();`,
    [],
  ],
  [
    "code.realtime.presence",
    `db.channel("c").track({ at: 1 });`,
    [],
    `db.removeChannel(db.channel("c"));`,
    [],
  ],
  [
    "code.functions.invoke",
    `await db.functions.invoke("f");`,
    [],
    `db.functions.setAuth(token);`,
    [],
  ],
];

describe("each rule", () => {
  test.each(CASES)("%s", async (id, match, beside, miss, besideMiss) => {
    expect(await fired(match)).toEqual([id, ...beside].sort());
    expect(await fired(miss)).toEqual(besideMiss);
  });

  test("code.client.create", async () => {
    expect((await findings(DB)).map((f) => f.rule_id)).toEqual(["code.client.create"]);
    expect(await findings(`import { createClient } from "redis";\ncreateClient();`)).toEqual([]);
  });

  test("code.client.ssr", async () => {
    const source = (pkg: string) =>
      `import { createServerClient } from "${pkg}";\nexport const c = createServerClient(u, k, {});`;
    expect((await findings(source("@supabase/ssr"))).map((f) => f.rule_id)).toEqual([
      "code.client.ssr",
    ]);
    expect(await findings(source("@example/ssr"))).toEqual([]);
  });

  test("code.client.superseded-helper reports the import, not the factory's call", async () => {
    const source = (scope: string) =>
      `import { createClientComponentClient } from "${scope}/auth-helpers-nextjs";
createClientComponentClient();
createClientComponentClient();`;
    const [finding, ...more] = await findings(source("@supabase"));
    expect(more).toEqual([]);
    expect(finding).toMatchObject({
      rule_id: "code.client.superseded-helper",
      confidence: "certain",
      subject: { kind: "code-import", name: "@supabase/auth-helpers-nextjs", parent: "a.ts" },
      location: { line: 1, symbol: null },
    });
    expect(await findings(source("@example"))).toEqual([]);
  });

  test("an import of a type alone is an import of the package", async () => {
    const source = `import type { SupabaseClient } from "@supabase/auth-helpers-react";`;
    expect((await findings(source)).map((f) => f.rule_id)).toEqual([
      "code.client.superseded-helper",
    ]);
  });
});

describe("an unrelated object with the same method names", () => {
  let found: Finding[];
  beforeAll(async () => {
    found = await findings(`import { db, auth, store } from "./local";
await db.from("a").select("id, b(name)").or("x.eq.1");
await db.rpc("f");
await auth.signOut();
await auth.signUp({});
await store.storage.from("b").upload("p", body);
db.channel("c").on("broadcast", {}, f).subscribe();
await db.functions.invoke("f");`);
  });
  test("gives nothing certain or probable", () => {
    expect(found.filter((f) => f.confidence !== "possible")).toEqual([]);
  });
});

describe("a file call on a bucket handle", () => {
  test.each([
    `await db.storage.from("a").download("x");`,
    `await db.storage.from("a").throwOnError().download("x");`,
    `await db.storage.from("a").setHeader("k", "v").download("x");`,
    `await db.storage.throwOnError().from("a").download("x");`,
    `await db.storage.setHeader("k", "v").from("a").download("x");`,
    `await db.storage.throwOnError().setHeader("k", "v").from("a").download("x");`,
    `await db.storage.setHeader("k", "v").throwOnError().from("a").download("x");`,
  ])("%s", async (statement) => {
    expect(await fired(statement)).toEqual(["code.storage.object"]);
  });
  test("a handle that nothing is called on gives nothing", async () => {
    expect(await fired(`const bucket = db.storage.from("a");`)).toEqual([]);
    expect(await fired(`db.storage.throwOnError().from("a");`)).toEqual([]);
    expect(await fired(`db.storage.from("a").throwOnError();`)).toEqual([]);
    expect(await fired(`db.storage.from("a").setHeader("k", "v");`)).toEqual([]);
    expect(await fired(`db.storage.from("a").setHeader("k", "v").throwOnError();`)).toEqual([]);
  });
});

describe("an embedded select", () => {
  test.each([
    `count(), cellars(name)`,
    `count(), cellars(*)`,
    `cellars(*, name)`,
    `cellars(2nd_name)`,
  ])("%s is one", async (select) => {
    expect(await fired(`await db.from("a").select("${select}");`)).toContain(
      "code.data.embedded-select",
    );
  });
  test("aggregates alone are not one", async () => {
    expect(await fired(`await db.from("a").select("amount.sum(), count()");`)).toEqual([
      "code.data.query",
    ]);
  });
});

describe("realtime calls on a channel", () => {
  const chain = (count: number): string => `db.channel("c")${'.on("system", {}, f)'.repeat(count)}`;
  test.each(["send", "httpSend", "track", "untrack", "presenceState"])(
    "%s after any number of listeners",
    async (method) => {
      const rule = method.endsWith("end") ? "broadcast" : "presence";
      for (const count of [0, 1, 2, 3]) {
        for (const call of [`${method}({})`, `${method}({}).then(f)`]) {
          expect(await fired(`${chain(count)}.${call};`), `${String(count)} ${call}`).toEqual([
            `code.realtime.${rule}`,
          ]);
        }
      }
    },
  );
  test("a kept channel reports what it was made with once", async () => {
    const source = `const c = db.channel("x").on("postgres_changes", {}, f).subscribe();
c.unsubscribe();`;
    expect(await fired(source)).toEqual(["code.realtime.postgres-changes"]);
  });
  test("a listener of one kind and a later call of another give one finding each", async () => {
    const source = `const c = db.channel("x").on("broadcast", {}, f).subscribe();
c.track({});
c.unsubscribe();`;
    expect(await fired(source)).toEqual(["code.realtime.broadcast", "code.realtime.presence"]);
  });
  test("a listener on a channel that is kept bare is still read", async () => {
    const source = `const c = db.channel("x");
c.on("broadcast", {}, f);`;
    expect(await fired(source)).toEqual(["code.realtime.broadcast"]);
  });
});

test("a sign-in with a Web3 wallet", async () => {
  expect(await fired(`await db.auth.signInWithWeb3({ chain: "solana" });`)).toEqual([
    "code.auth.sign-in",
  ]);
});

describe("storage calls through a prefix", () => {
  const PREFIXES = [
    "",
    ".throwOnError()",
    '.setHeader("k", "v")',
    '.throwOnError().setHeader("k", "v")',
    '.setHeader("k", "v").throwOnError()',
    '.setHeader("k", "v").setHeader("k", "v")',
    '.throwOnError().throwOnError().setHeader("k", "v")',
  ];
  test.each(PREFIXES)("storage%s reaches both rules", async (prefix) => {
    const storage = `db.storage${prefix}`;
    expect(await fired(`await ${storage}.from("a").upload("p", body);`)).toEqual([
      "code.storage.object",
    ]);
    expect(await fired(`await ${storage}.createBucket("a");`)).toEqual(["code.storage.bucket"]);
    expect(await fired(`await ${storage}.listBuckets().then(f);`)).toEqual(["code.storage.bucket"]);
  });
  test("the vector client's method of the same name is not a bucket call", async () => {
    expect(await fired(`await db.storage.vectors.createBucket("a");`)).toEqual([]);
  });
  test.each([".analytics", ".throwOnError().vectors", '.setHeader("k", "v").analytics'])(
    "storage%s is neither a file nor a bucket call",
    async (client) => {
      expect(await fired(`await db.storage${client}.from("a").list();`)).toEqual([]);
      expect(await fired(`await db.storage${client}.createBucket("a");`)).toEqual([]);
    },
  );
  test.each(PREFIXES.slice(0, 5))("storage%s shows the bucket and its target", async (prefix) => {
    const target = async (bucket: string) =>
      (await findings(`${DB}await db.storage${prefix}.from(${bucket}).upload("p", body);`)).find(
        (finding) => finding.rule_id === "code.storage.object",
      );
    expect(await target(`"labels"`)).toMatchObject({
      subject: { name: expect.stringContaining('from("labels")') as string },
      target: "static",
    });
    expect(await target("bucket")).toMatchObject({ target: "dynamic" });
  });
});

describe("what an embedded select reads", () => {
  const embeds = async (source: string): Promise<number> =>
    (await fired(source)).filter((id) => id === "code.data.embedded-select").length;
  test.each([
    `await db.from("a").select("id, films!inner()").eq("films.x", 1);`,
    `await db.from("a").select("id, films!left()");`,
    `await db.from("a").select("id, films!fk!left()");`,
    `await db.from("a").select("id, films(\\tname)");`,
    'await db.from("a").select(`id,\n  films (\n    name\n  )`);',
    `await db.from("a").select("${"a,".repeat(100)} films(name)");`,
    // A quoted column with parentheses is read as an embed.
    `await db.from("a").select('"Price (USD)", name');`,
  ])("%s", async (source) => {
    expect(await embeds(source)).toBe(1);
  });
  test("a query kept in a variable reports its embed once", async () => {
    const source = `const q = db.from("a").select("id, b(name)");
await q.eq("x", 1);
await q.limit(1);`;
    expect(await embeds(source)).toBe(1);
  });
  test.each([
    'await db.from("a").select(`id, ${other}(name)`);',
    `await db.from("a").select("id, " + "b(name)");`,
    `await db.from("a").select("${"a,".repeat(4100)} films(name)");`,
  ])("does not read %s", async (source) => {
    expect(await embeds(source)).toBe(0);
  });
});

// What a kept value was made with is read where a call made on it reads it inline, and only once.
describe("an argument of a kept value", () => {
  const team = (match: Matcher): RulePack => ({
    ...pack,
    rules: [
      {
        ...(pack.rules.find((one) => one.id === "code.rpc.call") as Rule),
        id: "code.team.x",
        match,
      },
    ],
  });
  const lines = async (source: string, match: Matcher): Promise<number[]> =>
    (await findings(`${DB}${source}`, team(match))).map((one) =>
      one.location.input === "code" ? one.location.line : 0,
    );
  const argument = (member: string, value: string): Matcher => ({
    "sdk-argument": { member, position: 1, value: { exact: value } },
  });
  const at = (path: string, member: string, value: string): Matcher => ({
    all: [{ "sdk-call": path }, argument(member, value)],
  });

  test.each([
    ["from", 'db.from("pay")', "select", "from.select", "from"],
    ["schema.from", 'db.schema("s").from("pay")', "select", "schema.from.select", "from"],
    ["channel", 'db.channel("pay")', "subscribe", "channel.subscribe", "channel"],
    [
      "realtime.channel",
      'db.realtime.channel("pay")',
      "subscribe",
      "realtime.channel.subscribe",
      "channel",
    ],
    ["storage.from", 'db.storage.from("pay")', "list", "storage.from.list", "from"],
    [
      "a prefixed storage.from",
      'db.storage.throwOnError().from("pay")',
      "list",
      "storage.throwOnError.from.list",
      "from",
    ],
  ])("is the same inline and held: %s", async (_, handle, method, path, member) => {
    const match = at(path, member, "pay");
    expect(await lines(`await ${handle}.${method}();`, match)).toEqual([3]);
    expect(await lines(`const h = ${handle};\nawait h.${method}();`, match)).toEqual([4]);
  });

  test.each([
    ["rpc", 'db.rpc("wipe")'],
    ["functions.invoke", 'db.functions.invoke("wipe")'],
    ["storage.emptyBucket", 'db.storage.emptyBucket("wipe")'],
  ])("is read once where the call that carries it matched: %s", async (path, call) => {
    const match = argument(path.split(".").at(-1) ?? "", "wipe");
    expect(await lines(`await ${call};`, match)).toEqual([3]);
    expect(await lines(`const q = ${call};\nawait q.then(f);\nawait q.catch(f);`, match)).toEqual([
      3,
    ]);
  });

  test("is read over the whole chain inside a `not`", async () => {
    const match: Matcher = {
      any: [
        { "sdk-call": "from.delete" },
        { all: [{ "sdk-call": "from.delete.*" }, { not: argument("from", "tmp") }] },
      ],
    };
    const inline = 'await db.from("tmp").delete().eq("a", 1);';
    const held = 'const t = db.from("tmp").delete();\nawait t.eq("a", 1);';
    expect(await lines(inline, match)).toEqual([]);
    expect(await lines(held, match)).toEqual([3]);
  });

  test("is read on a later call when the rule matched no earlier one", async () => {
    const source = `const q = db.from("a").select("id");\nawait q.eq("tenant", 1);`;
    expect(await lines(source, at("from.select.eq", "select", "id"))).toEqual([4]);
  });
});

// R10
describe("many calls that pass one long literal", () => {
  const source = `const s = "${"(".repeat(8000)}";\n${'db.from("a").select(s);\n'.repeat(5000)}`;
  test("are matched in time", { timeout: 60_000 }, async () => {
    const started = performance.now();
    expect(await fired(source)).toHaveLength(5000);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
