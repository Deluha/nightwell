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

  test("names the tsconfig that extends a package, and not a missing relative one", async () => {
    const result = await scan({
      "tsconfig.json": `{ "extends": ["@tsconfig/strictest", "./.generated/tsconfig"] }`,
    });
    expect(result.coverage).toEqual([
      {
        query: "code-tracking",
        status: "partial",
        rows: 1,
        detail: "it extends a package, whose path aliases are not read: tsconfig.json",
      },
    ]);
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
    [{ nodes: 1 }, "over 1 nodes in the project"],
    [{ rounds: 1 }, "no fixed point in 1 rounds"],
  ])("says %j was reached", async (limits, reason) => {
    expect((await tracked(source, limits)).limited).toContain(reason);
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
