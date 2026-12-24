import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { extractFacts } from "../../src/codescan/extract.ts";
import { createResolver } from "../../src/codescan/resolve.ts";
import { scanProject, type Scan } from "../../src/codescan/scan.ts";
import { parseSource } from "../../src/codescan/syntax.ts";
import { trackClients, type TrackLimits } from "../../src/codescan/track.ts";
import { loadCodePack } from "../../src/engine/pack.ts";

const pack = loadCodePack().code;
const JS = "@supabase/supabase-js";
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;

async function scan(files: Files): Promise<Scan> {
  const root = mkdtempSync(join(tmpdir(), "nightwell-track-"));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return scanProject({ root, pack, ignore: [] });
}

const told = (result: Scan): string[] =>
  result.calls.map((one) => `${one.file} ${one.confidence} ${one.call}`).sort();
const calls = async (files: Files): Promise<string[]> => told(await scan(files));

const DB = `import { createClient } from "${JS}";
export const db = createClient(process.env.URL, process.env.KEY);
`;
const USE = `await db.from("cellars").select("*");`;

test("a check that throws while the calls are collected ends the tracking", async () => {
  const ran = trackClients({
    files: [{ path: "a.ts", blocks: [extractFacts(parseSource(`${DB}${USE}`, "ts"))] }],
    pack,
    resolve: () => ({ kind: "package", name: JS }),
    declares: () => false,
    check: () => {
      if (new Error().stack?.includes("Tracker.result")) throw new Error("stop collecting");
    },
  });
  await expect(ran).rejects.toThrow("stop collecting");
});

describe("certain", () => {
  test("direct use gives one fact for a chain, with its segments and target", async () => {
    const result = await scan({
      "a.ts": `${DB}await db.from("cellars").select("id").eq("id", 1);\nawait db.auth.signInWithOtp({});`,
    });
    expect(result.coverage).toEqual([]);
    expect(told(result)).toEqual([
      "a.ts certain client.auth.signInWithOtp",
      'a.ts certain client.from("cellars").select.eq',
    ]);
    expect(result.calls[0]).toMatchObject({
      file: "a.ts",
      line: 3,
      column: 7,
      source: "data-flow",
      target: "static",
      targetName: "cellars",
      segments: [
        { name: "from", called: true, arguments: ["static"] },
        { name: "select", called: true, arguments: ["static"] },
        { name: "eq", called: true, arguments: ["static", "dynamic"] },
      ],
    });
    expect(result.factories).toMatchObject([
      { package: JS, call: "createClient", confidence: "certain", targetName: null },
    ]);
    expect(JSON.stringify(result.factories)).not.toContain("URL");
  });

  test.each([
    [
      "a re-export chain",
      {
        "db.ts": DB,
        "b.ts": `export { db as base } from "./db";`,
        "c.ts": `export { base as db } from "./b.js";`,
        "u.ts": `import { db } from "./c";\n${USE}`,
      },
    ],
    [
      "export *",
      {
        "db.ts": DB,
        "index.ts": `export * from "./db";`,
        "u.ts": `import { db } from "./index";\n${USE}`,
      },
    ],
    [
      "a namespace import",
      {
        "db.ts": DB,
        "u.ts": `import * as all from "./db";\nawait all.db.from("cellars").select("*");`,
      },
    ],
    [
      "a default export",
      { "db.ts": `${DB}export default db;`, "u.ts": `import db from "./db";\n${USE}` },
    ],
    [
      "CommonJS",
      {
        "db.js": `const { createClient } = require("${JS}");\nmodule.exports = { db: createClient(a, b) };`,
        "u.js": `const { db } = require("./db");\n${USE}`,
      },
    ],
    [
      "a wrapper function",
      {
        "u.ts": `import { createClient } from "${JS}";\nfunction make() { return createClient(a, b); }\nconst db = make();\n${USE}`,
      },
    ],
    [
      "an async wrapper",
      {
        "u.ts": `import { createClient } from "${JS}";\nconst make = async () => createClient(a, b);\nconst db = await make();\n${USE}`,
      },
    ],
    [
      "a parameter",
      {
        "db.ts": DB,
        "q.ts": `export async function read(db) { ${USE} }`,
        "u.ts": `import { db } from "./db";\nimport { read } from "./q";\nread(db);`,
      },
    ],
    [
      "a factory passed around",
      {
        "u.ts": `import { createClient } from "${JS}";\nconst build = (f) => f(a, b);\nconst db = build(createClient);\n${USE}`,
      },
    ],
    [
      "a dynamic import",
      {
        "u.ts": `const { createClient } = await import("${JS}");\nconst db = createClient(a, b);\n${USE}`,
      },
    ],
  ])("follows %s", async (_, files) => {
    const result = await calls(files);
    expect(result).toHaveLength(1);
    expect(result[0]).toContain('certain client.from("cellars").select');
  });

  test("follows fields, constructor injection and inherited members", async () => {
    expect(
      await calls({
        "db.ts": DB,
        "repo.ts": `export class Repo { constructor(client) { this.client = client; } list() { return this.client.from("casks").select(); } }`,
        "base.ts": `import { db } from "./db";\nexport class Base { db = db; run() {} }`,
        "u.ts": `import { db } from "./db";
import { Repo } from "./repo";
import { Base } from "./base";
new Repo(db).list();
class Child extends Base { go() { return this.db.rpc("pour"); } }
new Child().db.from("lots").insert({});`,
      }),
    ).toEqual([
      'repo.ts certain client.from("casks").select',
      'u.ts certain client.from("lots").insert',
      'u.ts certain client.rpc("pour")',
    ]);
  });

  test("keeps the path through destructuring", async () => {
    expect(
      await calls({
        "u.ts": `${DB}const { auth, storage: files } = db;\nauth.getUser();\nfiles.from("labels").upload("x", f);`,
      }),
    ).toEqual([
      "u.ts certain client.auth.getUser",
      'u.ts certain client.storage.from("labels").upload',
    ]);
  });

  test("tells a kept query once for its own call and once for each call on it", async () => {
    expect(
      await calls({
        "u.ts": `${DB}const query = db.from("a").select();\nquery.eq("x", 1);\nconst { data } = await db.from("b").select();\ndata.map((row) => row);\nconst rows = await db.from("c").select();\nrows.data.filter(Boolean);`,
      }),
    ).toEqual([
      'u.ts certain client.from("a").select',
      'u.ts certain client.from("a").select.eq',
      'u.ts certain client.from("b").select',
      'u.ts certain client.from("c").select',
    ]);
  });
});

describe("targets", () => {
  test("are static only for a literal or a constant of the project", async () => {
    const result = await scan({
      "names.ts": `export const TABLE = "casks";\nexport const T = { lots: "lots" };`,
      "u.ts": `${DB}import { TABLE, T } from "./names";
import * as names from "./names";
db.from(TABLE).select();
db.from(T.lots).select();
db.from(names.TABLE).select();
db.from(pick()).select();
let other = "a"; other = next; db.from(other).select();
db.from("x".repeat(2)).select();
db.from("bad\\u0007name").select();
db.from("y".repeat).select();
db.from("${"z".repeat(129)}").select();`,
    });
    expect(result.calls.map((one) => [one.target, one.targetName])).toEqual([
      ["static", "casks"],
      ["static", "lots"],
      ["static", "casks"],
      ["dynamic", null],
      ["dynamic", null],
      ["dynamic", null],
      ["unknown", null],
      ["dynamic", null],
      ["unknown", null],
    ]);
    expect(result.calls[6]?.call).toBe("client.from(?).select");
  });

  test("never carry the text of another argument", async () => {
    const result = await scan({
      "u.ts": `${DB}db.from("a").eq("secret-column", "secret-value");`,
    });
    expect(JSON.stringify(result.calls)).not.toContain("secret");
  });
});

describe("probable", () => {
  test.each([
    [
      "an annotation",
      `import type { SupabaseClient } from "${JS}";\nexport function f(db: SupabaseClient) { db.from("a").select(); }`,
    ],
    [
      "a local alias of the type",
      `import type { SupabaseClient } from "${JS}";\ntype Db = SupabaseClient<Database>;\nexport function f(db: Db) { db.from("a").select(); }`,
    ],
    [
      "an interface member",
      `import type { SupabaseClient } from "${JS}";\ninterface Ctx { db: SupabaseClient }\nexport function f({ db }: Ctx) { db.from("a").select(); }`,
    ],
    [
      "a typed field",
      `import type { SupabaseClient } from "${JS}";\nexport class R { constructor(private db: SupabaseClient) {} f() { this.db.from("a").select(); } }`,
    ],
  ])("by %s", async (_, source) => {
    const result = await scan({ "u.ts": source });
    expect(told(result)).toEqual(['u.ts probable client.from("a").select']);
    expect(result.calls[0]?.source).toBe("type-annotation");
  });

  test("by a type of another file, typeof a client included; a seen value still wins", async () => {
    expect(
      await calls({
        "db.ts": DB,
        "types.ts": `import type { db } from "./db";\nexport type Db = typeof db;`,
        "u.ts": `import type { Db } from "./types";\nexport function f(client: Db) { client.from("a").select(); }`,
        "v.ts": `import { db } from "./db";\nconst typed: typeof db = db;\ntyped.from("b").select();`,
      }),
    ).toEqual(['u.ts probable client.from("a").select', 'v.ts certain client.from("b").select']);
  });

  const accessor = {
    "u.ts": `const db = useSupabaseClient();\ndb.from("a").select();`,
    "k.ts": `export const load = ({ locals }) => locals.supabase.from("b").select();`,
    "l.ts": `export const load = ({ locals: { supabase } }) => supabase.from("c").select();`,
  };

  test("by an accessor, where the manifest declares its module", async () => {
    const result = await scan({
      ...accessor,
      "package.json": JSON.stringify({
        dependencies: { "@nuxtjs/supabase": "1", "@sveltejs/kit": "2" },
      }),
    });
    expect(told(result)).toEqual([
      'k.ts probable client.from("b").select',
      'l.ts probable client.from("c").select',
      'u.ts probable client.from("a").select',
    ]);
    expect(result.calls.map((one) => one.source)).toEqual(
      Array<string>(3).fill("framework-convention"),
    );
  });

  test("not by an accessor where the module is not declared", async () => {
    expect(await calls({ ...accessor, "package.json": "{}" })).toEqual([
      'k.ts possible client.from("b").select',
      'l.ts possible client.from("c").select',
    ]);
  });
});

describe("what a fact keeps", () => {
  test("keeps no argument of a method the pack does not name as taking a name", async () => {
    const result = await scan({
      "a.ts": `${DB}await db.auth.getUser("canary-one");
db.realtime.setAuth("canary-two");
await db.auth.admin.unknownMethod("canary-three");
await db.storage.from("cellar-bucket").upload("canary-four", body);`,
    });
    expect(told(result)).toEqual([
      "a.ts certain client.auth.admin.unknownMethod",
      "a.ts certain client.auth.getUser",
      "a.ts certain client.realtime.setAuth",
      'a.ts certain client.storage.from("cellar-bucket").upload',
    ]);
    expect(JSON.stringify(result)).not.toContain("canary");
  });

  test("records an accessor that gives no client as a probable fact", async () => {
    const files = { "u.ts": `const user = useSupabaseUser();\nuser.value.from("a").select();` };
    const declared = JSON.stringify({ dependencies: { "@nuxtjs/supabase": "1" } });
    const result = await scan({ ...files, "package.json": declared });
    expect(result.factories).toMatchObject([
      {
        package: "@nuxtjs/supabase",
        call: "useSupabaseUser",
        confidence: "probable",
        source: "framework-convention",
      },
    ]);
    expect(result.calls.filter((one) => one.confidence !== "possible")).toEqual([]);
    expect((await scan({ ...files, "package.json": "{}" })).factories).toEqual([]);
  });
});

describe("possible", () => {
  test.each([
    ["an unresolved parameter", `export const f = (supabase) => supabase.from("a").select();`],
    ["a property", `export const f = (ctx) => ctx.supabaseAdmin.from("a").select();`],
    [
      "an import that is not found",
      `import { supabase } from "~/nowhere";\nsupabase.from("a").select();`,
    ],
    [
      "a client from a state hook",
      `import { useState } from "react";\nimport { createClient } from "${JS}";\nconst [supabase] = useState(() => createClient(a, b));\nsupabase.from("a").select();`,
    ],
    [
      "a client from a context",
      `import { useContext } from "react";\nconst { supabaseClient } = useContext(Ctx);\nsupabaseClient.from("a").select();`,
    ],
  ])("for %s read by a client's name", async (_, source) => {
    const result = await scan({ "u.ts": source });
    expect(told(result)).toEqual(['u.ts possible client.from("a").select']);
    expect(result.calls[0]?.source).toBe("call-shape");
  });

  test.each([
    ["a local object of that name", `const supabase = { from: (x) => x };\nsupabase.from("a");`],
    ["a string of that name", `const supabase = "x";\nsupabase.toString();`],
    ["another name", `export const f = (client) => client.from("a").select();`],
    [
      "a factory of another package",
      `import { createClient } from "redis";\nconst db = createClient();\ndb.from("a");`,
    ],
    [
      "a factory of a project file",
      `import { createClient } from "./own";\nconst db = createClient();\ndb.from("a");`,
    ],
    ["a shadowing name", `${DB}function f(db) { db.from("a"); }`],
    ["a computed method", `${DB}db[method]("a");`],
    ["an array of clients", `${DB}const all = [db];\nall[0].from("a");`],
  ])("and nothing for %s", async (_, source) => {
    const files = {
      "u.ts": source,
      "own.ts": "export const createClient = () => ({ from() {} });",
    };
    expect(await calls(files)).toEqual([]);
  });
});

describe("linking", () => {
  const uses = (specifier: string) => `import { db } from "${specifier}";\n${USE}`;

  test.each([
    [
      "a tsconfig alias",
      {
        "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } }, }`,
        "src/lib/db.ts": DB,
        "src/u.ts": uses("@/lib/db"),
      },
    ],
    [
      "an extended jsconfig",
      {
        "base/tsconfig.base.json": `{ "compilerOptions": { "baseUrl": "../src" } }`,
        "jsconfig.json": `{ "extends": "./base/tsconfig.base" }`,
        "src/lib/db.ts": DB,
        "src/u.ts": uses("lib/db"),
      },
    ],
    [
      "a workspace package",
      {
        "package.json": `{ "workspaces": ["p/*"] }`,
        "p/db/package.json": `{ "name": "@w/db", "exports": { ".": "./src/index.ts" } }`,
        "p/db/src/index.ts": DB,
        "p/app/package.json": "{}",
        "p/app/u.ts": uses("@w/db"),
      },
    ],
    [
      "an import map",
      {
        "f/deno.json": `{ "imports": { "db/": "../shared/" } }`,
        "shared/db.ts": DB,
        "f/u.ts": uses("db/db.ts"),
      },
    ],
    [
      "an import map file",
      {
        "deno.jsonc": `{ "importMap": "./import_map.json" }`,
        "import_map.json": `{ "imports": { "db": "./db.ts" } }`,
        "db.ts": DB,
        "u.ts": uses("db"),
      },
    ],
  ])("follows %s", async (_, files: Files) => {
    const result = await scan(files);
    expect(result.coverage).toEqual([]);
    expect(result.calls).toMatchObject([{ confidence: "certain", targetName: "cellars" }]);
  });

  test("reads npm: and jsr: specifiers as their packages", async () => {
    expect(
      await calls({
        "u.ts": `import { createClient } from "npm:${JS}@2";\nimport { createClient as other } from "jsr:${JS}";\ncreateClient(a, b).from("a").select();\nother(a, b).rpc("f");`,
      }),
    ).toEqual(['u.ts certain client.from("a").select', 'u.ts certain client.rpc("f")']);
  });

  test("is silent on an extended package from elsewhere and on a missing file", async () => {
    const result = await scan({
      "tsconfig.json": `{ "extends": ["@tsconfig/strictest", "./.generated/tsconfig"] }`,
    });
    expect(result.coverage).toEqual([]);
  });

  test("reads an extended workspace package and a file of any .json name", async () => {
    const result = await scan({
      "package.json": `{ "workspaces": ["p/*"] }`,
      "p/base/package.json": `{ "name": "@w/base" }`,
      "p/base/tsconfig.json": `{ "extends": "./options.json" }`,
      "p/base/options.json": `{ "compilerOptions": { "paths": { "@/*": ["../../src/*"] } } }`,
      "tsconfig.json": `{ "extends": "@w/base" }`,
      "src/lib/db.ts": DB,
      "u.ts": uses("@/lib/db"),
    });
    expect(result.coverage).toEqual([]);
    expect(result.calls).toMatchObject([{ confidence: "certain", targetName: "cellars" }]);
  });

  test("ends on import cycles and on a wrapper that calls itself", async () => {
    expect(
      await calls({
        "a.ts": `export * from "./b";\nimport { x } from "./b";\nexport const y = x;\nx.from("a");`,
        "b.ts": `export * from "./a";\nimport { y } from "./a";\nexport const x = y;\nexport { z } from "./a";`,
        "c.ts": `${DB}function wrap(c, n) { return n ? wrap(c.schema("s"), n - 1) : c; }\nwrap(db, 3).from("a").select();\nlet q = db.from("b");\nwhile (more) q = q.eq("x", 1);`,
      }),
    ).toContain('c.ts certain client.from("b").eq');
  });
});

describe("limits", () => {
  async function tracked(sources: Files, limits: Partial<TrackLimits>) {
    const files = Object.entries(sources).map(([path, text]) => {
      return { path, blocks: [extractFacts(parseSource(text, "ts"))] };
    });
    return trackClients({
      pack,
      files,
      resolve: () => ({ kind: "package", name: JS }),
      declares: () => false,
      limits,
    });
  }
  const source = {
    "a.ts": `import { createClient } from "x";\nconst db = createClient();\ndb.from("a");\nconst b = c; const c = d; const d = db;`,
  };

  test.each([
    [{ values: 0 }, "over 0 values at one place"],
    [{ steps: 5 }, "over 5 steps"],
    [{ held: 0 }, "over 0 values in the project"],
    [{ nodes: 1 }, "over 1 entries in the project"],
    [{ rounds: 1 }, "no fixed point in 1 rounds"],
  ])("says %j was reached", async (limits, reason) => {
    const { limited } = await tracked(source, limits);
    expect(limited.map((one) => one.reason)).toContain(reason);
    expect(limited.map((one) => one.file)).toEqual(limited.map(() => "a.ts"));
  });

  test("counts the values held in all nodes toward one limit", async () => {
    // No node holds more than one value, and several hold one.
    const reasons = async (held: number) =>
      (await tracked(source, { held })).limited.map((one) => one.reason);
    expect(await reasons(1)).toEqual(["over 1 values in the project"]);
    expect(await reasons(100)).toEqual([]);
  });

  test("counts the value a node holds alone toward the limit of values", async () => {
    const two = {
      "a.ts": `import { createClient } from "x";\nconst db = createClient();\nlet q = db;\nq = db.from("b");`,
    };
    const reasons = async (values: number) =>
      (await tracked(two, { values })).limited.map((one) => one.reason);
    expect(await reasons(1)).toEqual(["over 1 values at one place"]);
    expect(await reasons(2)).toEqual([]);
  });

  async function composed(sources: Files, limits: Partial<TrackLimits>) {
    const files = Object.entries(sources).map(([path, text]) => {
      return { path, blocks: [extractFacts(parseSource(text, "ts"))] };
    });
    const composables = files.map(({ path }) => path).filter((path) => path.startsWith("c/"));
    return trackClients({
      pack,
      files,
      resolve: (_, specifier) => ({ kind: "module", path: `c/${specifier.slice(2)}.ts` }),
      declares: () => false,
      autoImports: () => composables,
      limits,
    });
  }
  const numbered = (length: number, line: (i: number) => string): string =>
    Array.from({ length }, (_, i) => line(i)).join("\n");

  test("looks up composables without trying every global against every file", async () => {
    const sources: Files = { "a.ts": numbered(1_000, (i) => `g${i}();`) };
    for (let i = 0; i < 100; i++) {
      sources[`c/c${i}.ts`] = `export * from "./base";\nexport const useC${i} = () => 1;`;
    }
    sources["c/base.ts"] = "";
    const { limited } = await composed(sources, { steps: 30_000 });
    expect(limited).toEqual([]);
  });

  test("bounds composables that all export * from one another, and says so", async () => {
    const sources: Files = { "a.ts": numbered(100, (i) => `g${i}();`) };
    const stars = numbered(100, (i) => `export * from "./c${i}";`);
    for (let i = 0; i < 100; i++) sources[`c/c${i}.ts`] = stars;
    expect((await composed(sources, { steps: 5_000_000 })).limited).toEqual([]);
    const { limited } = await composed(sources, { steps: 10_000 });
    expect(limited.map((one) => one.reason)).toEqual(["over 10000 steps"]);
  });

  test("names the file in the detail of a gap", async () => {
    const many = Array.from({ length: 70 }, (_, i) => `if (x) q = q.eq("c", ${i});`);
    const result = await scan({
      "ok.ts": DB,
      "big.ts": `import { db } from "./ok";\nlet q = db.from("a").select();\n${many.join("\n")}`,
    });
    const limits = result.coverage.filter((one) => one.status === "limit-exceeded");
    expect(limits.length).toBeGreaterThan(0);
    for (const one of limits) expect(one.detail).toMatch(/: big\.ts(:\d+)?$/);
  });

  test("keeps what was found and reports none when none is reached", async () => {
    expect((await tracked(source, {})).limited).toEqual([]);
    expect((await tracked(source, { rounds: 1 })).calls).toHaveLength(1);
  });
});

test("ends, and says so, on long and circular chains behind one another", async () => {
  const many = 3000;
  const chain = Array.from({ length: many }, (_, i) => `const o${i + 1} = { ...o${i} };`);
  const result = await scan({
    "a.ts": `const o0 = {};\n${chain.join("\n")}\no${many}.from("a");`,
    "b.js": `module.exports = require("./c");`,
    "c.js": `module.exports = require("./b");`,
    "d.js": `require("./b").from("a");`,
  });
  expect(result.calls).toEqual([]);
});

test("names only platform packages for factories and client types", () => {
  const names = [...pack.factories, ...pack.client_types].map((one) => one.package);
  expect(names.filter((name) => !pack.sdk_packages.includes(name))).toEqual([]);
});

test("links 5,000 files in under 20 s", { timeout: 60_000 }, async () => {
  const sources = new Map([
    ["db.ts", `import { createClient } from "${JS}";\nexport const db = createClient(a, b);`],
    ["index.ts", `export * from "./db";`],
  ]);
  for (let i = sources.size; i < 5000; i++) {
    sources.set(
      `f${i}.ts`,
      `import { db } from "./index";
export class Repo { constructor(client) { this.client = client; } list() { return this.client.from("t").select(); } }
export const run = () => new Repo(db).list();`,
    );
  }
  const files = [...sources].map(([path, text]) => ({
    path,
    blocks: [extractFacts(parseSource(text, "ts"))],
  }));
  const resolve = createResolver({
    files: new Set(sources.keys()),
    aliases: new Map(),
    importMaps: new Map(),
    packages: new Map(),
  });
  const started = performance.now();
  const result = await trackClients({ pack, files, resolve, declares: () => false });
  expect(performance.now() - started).toBeLessThan(20_000);
  expect(result.calls).toHaveLength(4998);
  expect(result.limited).toEqual([]);
});

describe("a variable that is reassigned from itself", () => {
  const FIRST = `let q = db.from("cellars").select("*");`;
  const step = (i: number) => `q = q.eq("c${i}", f.c${i});`;
  const ten = Array.from({ length: 10 }, (_, i) => i);
  const forms: [string, string, number][] = [
    ["conditionally", ten.map((i) => `if (f.c${i}) ${step(i)}`).join("\n"), 10],
    ["unconditionally", ten.map(step).join("\n"), 10],
    [
      "in a switch",
      `switch (f.kind) {\n${ten.map((i) => `case ${i}: ${step(i)} break;`).join("\n")}\n}`,
      10,
    ],
    ["in a loop", `for (const k of keys) { q = q.eq(k, 1); q = q.order(k); }`, 2],
  ];
  const source = (body: string) => `${DB}${FIRST}\n${body}\nawait q;`;

  test.each(forms)("%s ends with no gap and tells each call once", async (_, body, many) => {
    const result = await scan({ "a.ts": source(body) });
    expect(result.coverage).toEqual([]);
    expect(result.calls).toHaveLength(many + 1);
    for (const one of result.calls) {
      expect(one.call).toMatch(/^client\.from\("cellars"\)\.select(\.(eq|order))?$/);
      expect(one).toMatchObject({ target: "static", targetName: "cellars" });
    }
  });

  test("gives the same facts whatever order the files are listed in", async () => {
    const sources: Files = {
      "a.ts": `${DB}export let q = db.from("cellars").select("*");\nif (x) q = q.eq("a", 1);`,
      "b.ts": `import { q } from "./a";\nlet r = q;\nif (y) r = r.order("b");\nif (z) r = r.limit(1);\nif (y) r = r.eq("c", 1);\nif (z) r = r.neq("d", 2);\nif (y) r = r.gt("e", 3);`,
      "c.ts": `import { q } from "./a";\nlet s = q;\ns = s.range(0, 1);\ns = s.single();`,
    };
    const files = Object.entries(sources).map(([path, text]) => ({
      path,
      blocks: [extractFacts(parseSource(text, "ts"))],
    }));
    const run = async (listed: typeof files) => {
      const resolve = createResolver({
        files: new Set(Object.keys(sources)),
        aliases: new Map(),
        importMaps: new Map(),
        packages: new Map(),
      });
      const result = await trackClients({ pack, files: listed, resolve, declares: () => false });
      expect(result.limited).toEqual([]);
      return result.calls.map((one) => `${one.file}:${one.line} ${one.call}`).sort();
    };
    const listed = await run(files);
    expect(listed).toHaveLength(9);
    expect(await run([...files].reverse())).toEqual(listed);
  });
});

test("follows 30 levels of CommonJS re-exports that meet again", async () => {
  const files: Files = { "db.ts": DB };
  for (let i = 0; i < 30; i++) {
    for (const side of "ab") {
      files[`${side}${i}.js`] =
        `module.exports = c ? require("./a${i + 1}") : require("./b${i + 1}");`;
    }
  }
  files["a30.js"] = files["b30.js"] = `module.exports = { db: require("./db").db };`;
  files["m.js"] = `const x = require("./a0");\nx.db.from("a");\nx.other.run();`;
  const started = performance.now();
  const result = await scan(files);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(result.coverage).toEqual([]);
  expect(told(result)).toEqual(['m.js certain client.from("a")']);
});

describe("then, catch and finally end the chain", () => {
  test.each([
    `db.auth.getSession().then(f);`,
    `await db.auth.getSession();`,
    `db.auth.getSession().then(f).catch(g).finally(h);`,
    `db.auth.getSession().catch(g);`,
    `const p = db.auth.getSession();\np.finally(h);`,
  ])("in %j", async (use) => {
    const result = await scan({ "a.ts": `${DB}${use}` });
    expect(told(result)).toEqual(["a.ts certain client.auth.getSession"]);
  });

  test("on a chain and on a receiver known by its name", async () => {
    expect(
      await calls({
        "a.ts": `${DB}db.from("a").select().then(f);`,
        "b.ts": `supabase.from("b").select().then(f).catch(g);`,
      }),
    ).toEqual(['a.ts certain client.from("a").select', 'b.ts possible client.from("b").select']);
  });
});

test("stops linking soon after it is aborted", async () => {
  const controller = new AbortController();
  const imports = Array.from(
    { length: 5000 },
    (_, i) => `import "m${i}";\nimport x${i} from "n${i}";`,
  );
  let asked = 0;
  const linked = trackClients({
    pack,
    files: [{ path: "a.ts", blocks: [extractFacts(parseSource(imports.join("\n"), "ts"))] }],
    resolve: () => {
      if (++asked === 10) controller.abort();
      return null;
    },
    declares: () => false,
    signal: controller.signal,
  });
  await expect(linked).rejects.toThrow();
  expect(asked).toBeLessThan(1000);
});

test("says which manifest has more export patterns than are read", async () => {
  const many = 20_000;
  const exports = Object.fromEntries(
    Array.from({ length: many }, (_, i) => [`./k${i}/*`, "./*.js"]),
  );
  const result = await scan({
    "package.json": `{ "workspaces": ["w"] }`,
    "w/package.json": JSON.stringify({ name: "w", exports }),
    "a.ts": Array.from({ length: many }, (_, i) => `import "w/z${i}";`).join("\n"),
  });
  expect(result.coverage).toMatchObject([
    {
      query: "code-tracking",
      status: "limit-exceeded",
      detail: "its exports have too many patterns: w/package.json",
    },
  ]);
}, 20_000);

describe("what the README says is not followed, and what is", () => {
  const lost: [string, string][] = [
    ["an array", `const all = [db];\nall[0].from("a");`],
    ["an array pattern", `const [c] = [db];\nc.from("a");`],
    ["a map", `const all = new Map([["k", db]]);\nall.get("k").from("a");`],
    ["a rest parameter", `const f = (...[c]) => c.from("a");\nf(db);`],
    ["a generator's return", `function* f() { return db; }\nf().from("a");`],
    ["an enum", `enum E { C = db }\nE.C.from("a");`],
    ["a loop binding", `for (const c of [db]) c.from("a");`],
    ["a catch binding", `try { throw db; } catch (c) { c.from("a"); }`],
    ["this as a value", `class R { c = db; me() { return this; } }\nnew R().me().c.from("a");`],
    ["super", `class A { c() { return db; } }\nclass B extends A { d() { super.c().from("a"); } }`],
    ["a computed method name", `db[method]("a");`],
    ["a tag of a template", 'const f = (s, c) => c.from("a");\nf`x${db}`;'],
    ["a write to a property of another object", `const o = {};\no.c = db;\no.c.from("a");`],
  ];

  test.each(lost)("is not followed through %s", async (_, use) => {
    expect(await calls({ "a.ts": `${DB}${use}` })).toEqual([]);
  });

  test("does not read the `imports` of a package.json", async () => {
    const files = {
      "package.json": JSON.stringify({ name: "app", imports: { "#db": "./db.ts" } }),
      "db.ts": DB,
    };
    const from = (specifier: string): Promise<string[]> =>
      calls({ ...files, "a.ts": `import { db } from "${specifier}";\ndb.from("a");` });
    expect(await from("#db")).toEqual([]);
    expect(await from("./db")).toEqual(['a.ts certain client.from("a")']);
  });

  test("does not see the later call of a bound method", async () => {
    const bound = `const from = db.from.bind(db);\nfrom("a").select();`;
    // `bind` itself is a call of the client; what the bound method is called with is not read.
    expect(await calls({ "a.ts": `${DB}${bound}` })).toEqual(["a.ts certain client.from.bind"]);
  });

  test("does not read the expressions of a component's template", async () => {
    const vue = `<script setup lang="ts">\n${DB}</script>\n<template><a @click="db.from('a')" /></template>`;
    expect(await calls({ "a.vue": vue })).toEqual([]);
  });

  test.each([
    ["an object pattern", `const { c } = { c: db };\nc.from("a");`],
    ["a parameter pattern", `const f = ({ c }) => c.from("a");\nf({ c: db });`],
    ["a rest of an object pattern", `const { x, ...r } = { x: 1, c: db };\nr.c.from("a");`],
    ["a method name written as a literal", `db["from"]("a");`],
    ["a logical operator", `const c = first || db;\nc.from("a");`],
  ])("is followed through %s", async (_, use) => {
    expect(await calls({ "a.ts": `${DB}${use}` })).toEqual(['a.ts certain client.from("a")']);
  });
});

describe("a held channel reached through an alias of the configuration", () => {
  const files = {
    "web/src/lib/db.ts": DB,
    "web/src/room.ts": `import { db } from "@/lib/db";
const channel = db.channel("room");
channel.on("broadcast", { event: "e" }, () => {}).subscribe();
await channel.send({});`,
  };

  test("is followed to its later calls", async () => {
    const paths = JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } });
    expect(await calls({ ...files, "web/tsconfig.json": paths })).toEqual([
      'web/src/room.ts certain client.channel("room")',
      'web/src/room.ts certain client.channel("room").on.subscribe',
      'web/src/room.ts certain client.channel("room").send',
    ]);
  });
});

describe("a package named by a module URL", () => {
  const made = (url: string): string =>
    `import { createClient } from "${url}";\nconst db = createClient();\ndb.from("a");`;
  const followed = ['a.ts certain client.from("a")'];

  test.each([
    `https://esm.sh/${JS}`,
    `https://esm.sh/${JS}@2.45.0?target=deno&token=canary-query`,
    `https://cdn.skypack.dev/${JS}@2`,
  ])("is the package of %s", async (url) => {
    const result = await scan({ "a.ts": made(url) });
    expect(told(result)).toEqual(followed);
    expect(result.imports).toEqual([
      { file: "a.ts", line: 1, column: 1, package: JS, typeOnly: false },
    ]);
    expect(JSON.stringify(result)).not.toContain("canary");
  });

  test.each([
    `http://esm.sh/${JS}`,
    `https://esm.sh.example.com/${JS}`,
    `https://cdn.example.com/${JS}`,
    `https://example.com/https://esm.sh/${JS}`,
    `https://esm.sh//${JS}`,
  ])("is not read from %s", async (url) => {
    const result = await scan({ "a.ts": made(url) });
    expect(told(result)).toEqual([]);
    expect(result.imports).toEqual([]);
  });

  test.each([`https://esm.sh/${JS}?bundle`, `https://esm.sh/${JS}#part`])(
    "is the package of %s, which names no version",
    async (url) => {
      expect(await calls({ "a.ts": made(url) })).toEqual(followed);
    },
  );

  test.each([`https://esm.sh/v135/${JS}@2`, "https://esm.sh/sb_secret_abcdefgh"])(
    "records no import for %s",
    async (url) => {
      expect((await scan({ "a.ts": made(url) })).imports).toEqual([]);
    },
  );

  test("is read through an import map", async () => {
    const result = await scan({
      "deno.json": JSON.stringify({ imports: { sb: `https://esm.sh/${JS}@2` } }),
      "a.ts": made("sb"),
    });
    expect(told(result)).toEqual(followed);
    expect(result.imports).toMatchObject([{ package: JS }]);
  });
});

describe("what an import records", () => {
  test.each([
    "$env/static/canary",
    "$app/canary",
    "~/canary",
    "#imports/canary",
    "lib?token=canary",
    "!!raw-loader!./canary",
  ])("is nothing for %s, which is no package name", async (specifier) => {
    const result = await scan({
      "package.json": JSON.stringify({ dependencies: { "@sveltejs/kit": "2" } }),
      "a.ts": `import x from "${specifier}";`,
    });
    expect(result.imports).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("canary");
  });
});

describe("a receiver that a composable gives", () => {
  const nuxt = JSON.stringify({ dependencies: { nuxt: "4" } });
  const made = `import { createClient } from "${JS}";\nconst c = createClient();\n`;
  const extended = `import { SupabaseClient } from "${JS}";\nclass Sb extends SupabaseClient {}\n`;
  const page = `const supabase = useSb();\nsupabase.from("a").select();`;
  const onPage = async (composable: string, use: string): Promise<string[]> =>
    (
      await calls({ "package.json": nuxt, "composables/c.ts": composable, "pages/a.ts": use })
    ).filter((one) => !one.startsWith("composables/"));

  test.each([
    [
      "a mock or the client",
      `export const useSb = () => useRuntimeConfig().mock ? { from: () => mock } : useNuxtApp().$sb;`,
    ],
    [
      "nothing or the client",
      `export const useSb = () => import.meta.server ? {} : useNuxtApp().$sb;`,
    ],
    ["a copy of the client", `export const useSb = () => ({ ...useNuxtApp().$sb });`],
    [
      "bound methods",
      `${made}export const useSb = () => ({ from: c.from.bind(c), storage: c.storage });`,
    ],
    ["a subclass of the client", `${extended}export const useSb = () => new Sb();`],
    [
      "a string or the client",
      `export const useSb = () => import.meta.server ? "" : useNuxtApp().$sb;`,
    ],
  ])("still tells the call on %s", async (_, composable) => {
    expect(await onPage(composable, page)).toEqual(['pages/a.ts possible client.from("a").select']);
  });

  test("still tells the call on a parameter that a mock and the client are passed to", async () => {
    const result = await calls({
      "package.json": nuxt,
      "composables/c.ts": `export const useSb = (supabase) => supabase.from("x").select();`,
      "pages/a.ts": `useSb({ from: () => 1 });\nuseSb(useNuxtApp().$sb);`,
    });
    expect(result).toEqual(['composables/c.ts possible client.from("x").select']);
  });

  test("still tells the call on a namespace or the client", async () => {
    const result = await calls({
      "package.json": nuxt,
      "lib/mock.ts": `export const from = (table) => ({ select: () => [] });`,
      "composables/c.ts": `import * as mock from "../lib/mock";
export const useDb = () => useRuntimeConfig().public.mock ? mock : useNuxtApp().$supabase;`,
      "pages/a.ts": `const supabase = useDb();\nawait supabase.from("bottles").select();`,
    });
    expect(result).toEqual(['pages/a.ts possible client.from("bottles").select']);
  });

  test("still tells the call on a parameter that is also passed a string", async () => {
    const result = await calls({
      "package.json": nuxt,
      "composables/c.ts": `export const useRows = async (supabase, table) => supabase.from(table).select();`,
      "pages/a.ts": `useRows("bottles");\nuseRows(useNuxtApp().$sb, "x");`,
    });
    expect(result).toEqual(["composables/c.ts possible client.from(?).select"]);
  });

  test("tells nothing on an object that is imported by name", async () => {
    const composable = `export const useSb = () => ({});`;
    const use = `import { useSb } from "~/composables/c";\n${page}`;
    expect(await onPage(composable, use)).toEqual([]);
  });
});

describe("an alias that nothing resolves", () => {
  test("is recorded where it has the shape of a package name", async () => {
    const specifiers = ["@components/Canary", "db/canary", "virtual-x"];
    const result = await scan({ "a.ts": specifiers.map((one) => `import "${one}";`).join("\n") });
    expect(result.imports.map((one) => one.package)).toEqual([
      "@components/Canary",
      "db",
      "virtual-x",
    ]);
  });
});

describe("a composable that Nuxt imports by itself", () => {
  const nuxt = JSON.stringify({ dependencies: { nuxt: "4" } });
  const composable = `import { createClient } from "${JS}";
export const useDb = () => createClient();`;
  const page = `const db = useDb();\ndb.from("a");`;
  const files = { "package.json": nuxt, "composables/db.ts": composable, "pages/a.ts": page };
  const found = ['pages/a.ts probable client.from("a")'];

  test.each(["composables", "app/composables"])("is found in %s/", async (directory) => {
    const result = await scan({
      "package.json": nuxt,
      [`${directory}/db.ts`]: composable,
      "pages/a.ts": page,
    });
    expect(told(result)).toEqual(found);
    expect(result.calls[0]).toMatchObject({ source: "framework-convention" });
  });

  test("is not given to the files of server/", async () => {
    const result = await calls({
      ...files,
      "server/utils/db.ts": `export const useDb = () => makeSomethingElse();`,
      "server/api/a.ts": page,
    });
    expect(result).toEqual(found);
  });

  test("leaves an accessor of the same name what it gives", async () => {
    const result = await scan({
      "package.json": JSON.stringify({ dependencies: { nuxt: "4", "@nuxtjs/supabase": "1" } }),
      "composables/s.ts": `import { createClient } from "${JS}";
export const useSupabaseClient = () => createClient();`,
      "pages/a.ts": `useSupabaseClient().from("a");`,
    });
    expect(result.coverage).toEqual([]);
    expect(told(result)).toEqual(found);
  });

  test("leaves the client of an accessor that it wraps", async () => {
    const result = await scan({
      "package.json": JSON.stringify({ dependencies: { nuxt: "4", "@nuxtjs/supabase": "1" } }),
      "composables/s.ts": `export const useSupabaseClient = () => useNuxtApp().$supabase;`,
      "pages/a.ts": `useSupabaseClient().from("a");
const db = useSupabaseClient();
db.from("b");`,
    });
    expect(result.coverage).toEqual([]);
    expect(told(result)).toEqual([
      'pages/a.ts probable client.from("a")',
      'pages/a.ts probable client.from("b")',
    ]);
  });

  test.each([
    [
      "a client passed to it",
      `export const useRows = (db) => db.from("x");`,
      `import { createClient } from "${JS}";
useRows(createClient());`,
      'composables/c.ts probable client.from("x")',
    ],
    [
      "a client it passes to a callback",
      `import { createClient } from "${JS}";
export const withDb = (cb) => cb(createClient());`,
      `withDb((db) => db.from("x"));`,
      'pages/a.ts probable client.from("x")',
    ],
    [
      "a client passed to a class it gives",
      `class Rows { constructor(db) { db.from("x"); } }
export const useRows = () => Rows;`,
      `import { createClient } from "${JS}";
const Made = useRows();
new Made(createClient());`,
      'composables/c.ts probable client.from("x")',
    ],
    [
      "a client passed to a subclass of a class it gives",
      `class Rows { constructor(db) { db.from("x"); } }\nexport const useRows = () => Rows;`,
      `import { createClient } from "${JS}";\nclass Own extends useRows() {}\nnew Own(createClient());`,
      'composables/c.ts probable client.from("x")',
    ],
  ])("is no surer of %s than of itself", async (_, composableText, use, call) => {
    const result = await calls({
      "package.json": nuxt,
      "composables/c.ts": composableText,
      "pages/a.ts": use,
    });
    expect(result).toEqual([call]);
  });

  test("is followed through `export *` of the package of a factory, and of no other", async () => {
    const through = (from: string): Promise<string[]> =>
      calls({
        "package.json": nuxt,
        "composables/i.ts": `export * from "${from}";`,
        "pages/a.ts": `createClient().from("a");`,
      });
    expect(await through(JS)).toEqual(found);
    expect(await through("another-package")).toEqual([]);
  });

  test("is not found where a barrel file exports it too", async () => {
    expect(await calls({ ...files, "composables/index.ts": `export * from "./db";` })).toEqual([]);
  });

  test("is found from a component", async () => {
    const vue = `<script setup lang="ts">\n${page}\n</script>`;
    const result = await calls({ ...files, "pages/a.ts": "", "pages/b.vue": vue });
    expect(result).toEqual(['pages/b.vue probable client.from("a")']);
  });

  test.each([
    ["no manifest names the framework", { "package.json": "{}" }],
    ["two files export the name", { "composables/other.ts": composable }],
    ["a local name wins", { "pages/a.ts": `const useDb = () => null;\n${page}` }],
    ["an imported name wins", { "pages/a.ts": `import { useDb } from "elsewhere";\n${page}` }],
    [
      "a name of another script block wins",
      {
        "pages/a.ts": "",
        "pages/b.vue": `<script>\nimport { useDb } from "elsewhere";\n</script>\n<script setup>\n${page}\n</script>`,
      },
    ],
    [
      "a nested directory is not read",
      { "composables/db.ts": "", "composables/deep/db.ts": composable },
    ],
  ])("is not found where %s", async (_, change) => {
    expect(await calls({ ...files, ...change })).toEqual([]);
  });
});

describe("the fixture", () => {
  test("follows each planted channel and bucket call that has an operation", async () => {
    const root = join(import.meta.dirname, "../../fixture");
    const result = await scanProject({ root, pack, ignore: [] });
    expect(told(result)).toEqual(
      expect.arrayContaining(
        [
          'tasting-room/realtime.ts certain client.channel("pour").send',
          'tasting-room/realtime.ts certain client.channel("tasting-room").track',
          "tasting-room/realtime.ts certain client.channel(?).on.subscribe",
          'hostile/strings.ts certain client.storage.from("##[group]labels").list',
          'hostile/strings.ts certain client.storage.from("../../etc/passwd").list',
          "hostile/strings.ts certain client.channel(?).on",
        ].map((call) => `app/web/src/app/${call}`),
      ),
    );
  });
});

describe("long specifiers", () => {
  const query = `?deps=${"left-pad@1.0.0,".repeat(20)}#part`;
  const url = `https://esm.sh/${JS}@2.45.0`;

  test.each([
    ["an import", (at: string) => `import { createClient } from "${at}";`, "createClient"],
    ["import()", (at: string) => `const all = await import("${at}");`, "all.createClient"],
    ["require", (at: string) => `const all = require("${at}");`, "all.createClient"],
  ])("a URL cut at its query is followed through %s", async (_, line, callee) => {
    const files = (at: string) => ({
      "a.ts": `${line(at)}\nconst db = ${callee}("u", "k");\nawait db.from("cellars").select();`,
    });
    const short = await scan(files(url));
    const long = await scan(files(url + query));
    expect(short.calls).toHaveLength(1);
    expect(told(long)).toEqual(told(short));
    expect(long.imports).toEqual(short.imports);
    expect(long.coverage).toEqual([]);
  });

  test("a URL cut at its query is followed through re-exports and type imports", async () => {
    const at = url + query;
    const result = await scan({
      "a.ts": `export * from "${at}";`,
      "b.ts": `export { createClient as make } from "${at}";`,
      "c.ts": `import { createClient } from "./a";\ncreateClient("u", "k").from("cellars");`,
      "d.ts": `import { make } from "./b";\nmake("u", "k").from("barrels");`,
      "e.ts": `import type { SupabaseClient } from "${at}";\nexport const run = (db: SupabaseClient) => db.from("racks");`,
      "f.ts": `export const run = (db: import("${at}").SupabaseClient) => db.from("corks");`,
    });
    expect(result.calls.map((one) => one.file).sort()).toEqual(["c.ts", "d.ts", "e.ts", "f.ts"]);
    expect(result.imports.map((one) => one.file).sort()).toEqual(["a.ts", "b.ts", "e.ts"]);
    expect(result.coverage).toEqual([]);
  });

  const gap = (path: string) => ({
    query: "code-tracking",
    status: "limit-exceeded",
    rows: 1,
    detail: `an import specifier or imported name over 200 characters is not followed: ${path}`,
  });
  const long = "x".repeat(201);

  test.each([
    ["an import", `import "${long}";`],
    ["import()", `await import("${long}");`],
    ["require", `require("${long}");`],
    ["a re-export of all", `export * from "${long}";`],
    ["a re-export by name", `export { a } from "${long}";`],
    ["a type of import()", `let a: import("${long}").A;`],
    ["a URL still long without its query", `import "https://example.supabase.co/${long}";`],
    ["an imported name", `import { ${long} } from "x";`],
    ["a re-exported name", `export { ${long} } from "x";`],
    ["the name of an imported type", `let a: import("x").${long};`],
  ])("one too long to keep is a gap: %s", async (_, line) => {
    const result = await scan({ "a.ts": line });
    expect(result.coverage).toEqual([gap("a.ts")]);
    expect(result.status).toBe("incomplete");
  });

  test("a file with many is told once", async () => {
    const lines = `import "${long}";\nimport a from "${long}y";\nrequire("${long}");`;
    const block = `<script>\n${lines}\n</script>\n`;
    const result = await scan({ "a.ts": lines, "b.vue": block + block });
    expect(result.coverage).toEqual([gap("a.ts"), gap("b.vue")]);
    expect(result.code?.files).toEqual({ parsed: 2, failed: 0, skipped: 0 });
  });

  const mapped = `https://example.supabase.co/x.js?v=${"1".repeat(210)}`;
  const config = (imports: Record<string, string>) => JSON.stringify({ imports });

  test.each([
    ["at the top level", config({ [mapped]: "./db.ts" })],
    ["in a scope", JSON.stringify({ scopes: { "./": { [mapped]: "./db.ts" } } })],
    ["without the query", config({ "https://example.supabase.co/x.js": "./db.ts" })],
  ])("a URL cut at its query is a gap where an import map names it %s", async (_, map) => {
    const result = await scan({ "deno.json": map, "a.ts": `import "${mapped}";` });
    expect(result.coverage).toEqual([gap("a.ts")]);
  });

  test.each([
    ["there is no import map", {}],
    [
      "the map names another URL",
      { "deno.json": config({ [`${mapped}0`.replace("x.js", "y.js")]: "./db.ts" }) },
    ],
    ["the map is of another directory", { "sub/deno.json": config({ [mapped]: "./db.ts" }) }],
  ])("a URL cut at its query is no gap where %s", async (_, files: Files) => {
    const result = await scan({ ...files, "a.ts": `import "${mapped}";` });
    expect(result.coverage).toEqual([]);
  });

  test("a URL cut at its query is no gap where the key is a prefix key equal to what is kept", async () => {
    const kept = "https://example.supabase.co/lib/";
    const result = await scan({
      "deno.json": config({ [kept]: "./lib/" }),
      "a.ts": `import "${kept}?v=${"1".repeat(210)}";`,
    });
    expect(result.coverage).toEqual([]);
  });

  test("one of 200 characters is kept", async () => {
    const name = "x".repeat(200);
    const result = await scan({ "a.ts": `import "${name}";\nimport { ${name} } from "y";` });
    expect(result.coverage).toEqual([]);
  });
});

describe("the import map a configuration names", () => {
  const files = {
    "deno.json": '{ "importMap": "./maps.json" }',
    "maps.json": `{ "imports": { "db": "npm:${JS}" } }`,
    "a.ts": `import { createClient } from "db";\ncreateClient("u", "k").from("cellars");`,
  };

  test("is read under any .json name", async () => {
    const result = await scan(files);
    expect(result.calls.map((one) => one.file)).toEqual(["a.ts"]);
    expect(result.coverage).toEqual([]);
  });

  test("is not read where it is ignored", async () => {
    const result = await scan({ ...files, ".gitignore": "maps.json\n" });
    expect(result.calls).toEqual([]);
    expect(result.coverage.map((entry) => entry.detail)).toEqual([
      "the import map it names is not read: deno.json",
    ]);
  });
});
