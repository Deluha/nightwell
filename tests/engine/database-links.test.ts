// The database object a code finding names: each way a call can name one, and each case with no link.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { scanProject } from "../../src/codescan/scan.ts";
import { joinCode, type CodeOptions } from "../../src/engine/code.ts";
import { loadCodePack, loadRulePack } from "../../src/engine/pack.ts";
import { keepFromPack, pseudonymize } from "../../src/engine/pseudonymize.ts";
import type { Finding, Subject } from "../../src/model/finding.ts";
import type { AuditReport } from "../../src/model/report.ts";
import { emptySnapshot, relation, routine } from "./build.ts";

const DB = `import { createClient } from "@supabase/supabase-js";
const db = createClient(process.env.URL, process.env.KEY);
`;
const root = mkdtempSync(join(tmpdir(), "nightwell-links-"));
let made = 0;
const pack = loadRulePack();
const codePack = loadCodePack().code;
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const snapshot = emptySnapshot();
snapshot.relations = [
  relation("public", "cellars"),
  relation("public", "bottles"),
  relation("sales", "orders"),
  relation("public", "recent", { kind: "view" }),
  relation("public", "totals", { kind: "materialized-view" }),
  relation("public", "remote", { kind: "foreign-table" }),
  relation("public", "events", { kind: "partitioned-table", partitions: 2 }),
  relation("public", "counter", { kind: "sequence" }),
  relation("public", "__proto__"),
  relation("public", "constructor"),
  relation("public", "a\nb"),
  relation("a.b", "c"),
];
snapshot.routines = [
  routine("public", "restock", null, { signature: "n integer" }),
  routine("public", "close", null, { signature: "n integer" }),
  routine("public", "close", null, { signature: "n text" }),
  routine("sales", "close", null),
  routine("public", "tidy", null, { kind: "procedure" }),
];
snapshot.buckets = [
  { id: "labels", name: "labels", public: false },
  { id: "b-1", name: "Photos", public: false },
  { id: "b-2", name: "", public: false },
  { id: "c\td", name: "tabbed", public: false },
];

/** A directory of its own that holds the source as `a.ts`, and the other files. */
function project(source: string, files: Record<string, string> = {}): string {
  const dir = join(root, String((made += 1)));
  mkdirSync(dir);
  for (const [name, text] of Object.entries({ "a.ts": source, ...files })) {
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

async function findings(
  source: string,
  options: Partial<CodeOptions> = {},
  files: Record<string, string> = {},
): Promise<Finding[]> {
  const scan = await scanProject({ root: project(source, files), pack: codePack, ignore: [] });
  const empty = { rules: [], findings: [] } as unknown as AuditReport;
  const all = {
    inline: true,
    refuses: () => false,
    database: { snapshot, pack: codePack },
    ...options,
  };
  return (await joinCode(empty, pack, scan, all)).report.findings;
}

const shown = ({ kind, schema, name, signature }: Subject): string =>
  `${kind} ${schema === null ? "" : `${schema}.`}${name}${signature === null ? "" : `(${signature})`}`;

/** What the findings of the statements reach, without the client's own creation. */
async function reached(statements: string, options?: Partial<CodeOptions>): Promise<string[]> {
  const found = await findings(`${DB}${statements}\n`, options);
  return found.flatMap(({ reaches }) => (reaches === undefined ? [] : [shown(reaches)]));
}

const changes = (filter: string): string =>
  `db.channel("c").on("postgres_changes", ${filter}, f).subscribe();`;

const BOTTLES = `{ schema: "public", table: "bottles" }`;
const heard = `.on("postgres_changes", ${BOTTLES}, f)`;

const LINKED: [string, string, string[]][] = [
  ["a bucket with an empty name", `await db.storage.from("b-2").list();`, ["bucket b-2"]],
  ["a schema with a dot", `await db.schema("a.b").from("c").select();`, ["table a.b.c"]],
  [
    "a presence and a broadcast listener beside a table's",
    `db.channel("c").on("presence", { event: "sync" }, g)${heard}` +
      `.on("broadcast", { event: "x" }, h).subscribe();`,
    ["table public.bottles", "table public.bottles", "table public.bottles"],
  ],
  [
    "a channel of the realtime client",
    `db.realtime.channel("c")${heard}.subscribe();`,
    ["table public.bottles"],
  ],
  [
    "a later listener of the realtime client",
    `db.realtime.channel("c").on("presence", { event: "sync" }, g)${heard}.subscribe();`,
    ["table public.bottles", "table public.bottles"],
  ],
  ["a table", `await db.from("cellars").select();`, ["table public.cellars"]],
  ["a schema named", `await db.schema("sales").from("orders").select();`, ["table sales.orders"]],
  [
    "a constant name",
    `const TABLE = "cellars";\nawait db.from(TABLE).select();`,
    ["table public.cellars"],
  ],
  ["a view", `await db.from("recent").select();`, ["view public.recent"]],
  ["a materialized view", `await db.from("totals").select();`, ["materialized-view public.totals"]],
  ["a foreign table", `await db.from("remote").select();`, ["foreign-table public.remote"]],
  ["a partitioned table", `await db.from("events").select();`, ["table public.events"]],
  ["a function", `await db.rpc("restock");`, ["function public.restock(n integer)"]],
  ["an overloaded function", `await db.rpc("close");`, ["function public.close"]],
  ["a function of a schema", `await db.schema("sales").rpc("close");`, ["function sales.close()"]],
  ["a bucket", `await db.storage.from("labels").list();`, ["bucket labels"]],
  ["a bucket by its id", `await db.storage.from("b-1").download("p");`, ["bucket Photos"]],
  ["a bucket method", `await db.storage.emptyBucket("labels");`, ["bucket labels"]],
  [
    "a realtime table",
    changes(`{ event: "*", schema: "public", table: "bottles" }`),
    ["table public.bottles"],
  ],
  [
    "one table twice",
    `db.channel("c").on("postgres_changes", { schema: "public", table: "bottles" }, f)` +
      `.on("postgres_changes", { schema: "public", table: "bottles" }, g).subscribe();`,
    ["table public.bottles"],
  ],
  [
    "a name of an object's own property",
    `await db.from("__proto__").select();`,
    ["table public.__proto__"],
  ],
  ["another such name", `await db.from("constructor").select();`, ["table public.constructor"]],
];

const UNLINKED: [string, string][] = [
  [
    "a listener event that cannot be read beside one that can",
    `db.channel("c")${heard}.on(kind, ${BOTTLES}, g).subscribe();`,
  ],
  [
    "a table that cannot be read beside one that can",
    `db.channel("c")${heard}.on("postgres_changes", { schema: "public", table: name }, g).subscribe();`,
  ],
  ["a bucket that cannot be read", `await db.storage.from(name).list();`],
  ["a bucket whose id may not be shown", `await db.storage.from("c\\td").list();`],
  ["a table whose name may not be shown", `await db.from("a\\nb").select();`],
  ["a schema and a table that join as another pair", `await db.schema("a").from("b.c").select();`],
  ["a later spread in a filter", changes(`{ schema: "public", table: "bottles", ...rest }`)],
  [
    "a spread of a known constant",
    `const base = { event: "*" };\n${changes(`{ ...base, schema: "public", table: "bottles" }`)}`,
  ],
  [
    "a spread inside a constant filter",
    `const f = { ...o, schema: "public", table: "bottles" };\n${changes("f")}`,
  ],
  ["a computed key in a filter", changes(`{ schema: "public", table: "bottles", [key]: "x" }`)],
  ["a dynamic name", `await db.from(name).select();`],
  ["a dynamic schema", `await db.schema(area).from("cellars").select();`],
  ["a missing object", `await db.from("casks").select();`],
  ["a name of no object", `await db.from("toString").select();`],
  ["a sequence", `await db.from("counter").select();`],
  ["a procedure", `await db.rpc("tidy");`],
  ["a function read as a table", `await db.from("restock").select();`],
  ["a missing bucket", `await db.storage.from("corks").list();`],
  ["a realtime filter without a schema", changes(`{ table: "bottles" }`)],
  ["a realtime filter without a table", changes(`{ schema: "public" }`)],
  [
    "two tables",
    `db.channel("c").on("postgres_changes", { schema: "public", table: "bottles" }, f)` +
      `.on("postgres_changes", { schema: "public", table: "cellars" }, g).subscribe();`,
  ],
];

/** What the findings on the last line of the statements reach. */
async function reachedLast(statements: string): Promise<string[]> {
  const source = `${DB}${statements}\n`;
  const last = source.split("\n").length - 1;
  const found = (await findings(source)).filter(
    ({ location }) => location.input === "code" && location.line === last,
  );
  expect(found.length).toBeGreaterThan(0);
  return found.flatMap(({ reaches }) => (reaches === undefined ? [] : [shown(reaches)]));
}

const either = (one: string, other: string): string => `(x ? ${one} : ${other})`;
const CELLARS = `db.from("cellars")`;

/** A call on a value that holds more than one query, on the last line. */
const MERGED_UNLINKED: [string, string][] = [
  ["two tables in branches", `await ${either(CELLARS, `db.from("bottles")`)}.select();`],
  [
    "a query that is replaced by one of no known name",
    `let q = ${CELLARS};\nif (x) q = db.from(name);\nawait q.select("id");`,
  ],
  [
    "two buckets",
    `const b = x ? db.storage.from("labels") : db.storage.from("b-1");\nawait b.list();`,
  ],
  [
    "a parameter given two queries",
    `all(${CELLARS});\nall(db.from("bottles"));\nfunction all(q) { return q.select("id"); }`,
  ],
  [
    "a function that returns one of two",
    `function pick() { if (x) return ${CELLARS}; return db.from("bottles"); }\nawait pick().select("id");`,
  ],
  [
    "two schemas",
    `await ${either(`db.schema("sales")`, `db.schema("a.b")`)}.from("orders").select();`,
  ],
  ["a schema beside none", `await ${either(`db.schema("sales")`, "db")}.from("cellars").select();`],
  [
    "a schema beside none, given to a parameter",
    `read(db);\nread(db.schema("sales"));\nfunction read(c) { return c.from("cellars").select(); }`,
  ],
  [
    "a schema beside none, a call before the last",
    `const c = x ? db.schema("sales") : db;\nconst q = c.from("cellars");\nawait q.select();`,
  ],
  [
    "the storage client beside the client",
    `const s = x ? db.storage : db;\nawait s.from("cellars").select();`,
  ],
  [
    "a merge some calls before the last",
    `let q = ${CELLARS};\nif (x) q = db.from("bottles");\nq = q.eq("id", 1);\nq = q.order("id");\nawait q.select("id");`,
  ],
  [
    "a merge that a loop carries",
    `let q = ${CELLARS};\nfor (; x; ) q = q.eq("id", 1);\nif (y) q = db.from("bottles");\nawait q.select("id");`,
  ],
];

const MERGED_LINKED: [string, string][] = [
  [
    "a filter added on one branch",
    `let q = ${CELLARS}.select();\nif (x) q = q.eq("id", 1);\nawait q.limit(1);`,
  ],
  [
    "a query reassigned in a loop",
    `let q = ${CELLARS};\nfor (; x; ) q = q.eq("id", 1);\nawait q.select("id");`,
  ],
  ["two branches of one table", `await ${either(CELLARS, CELLARS)}.select();`],
];

/**
 * A documented limit, not a wanted result (README.md, findings.md): a query made on a client the scan
 * does not recognise is not counted, so the link is the recognised one's. A change here changes both.
 */
const LIMIT_UNRECOGNISED: [string, string][] = [
  [
    "a variable",
    `async function list(supabase, archived) {\nlet q = db.from("cellars").select();\n` +
      `if (archived) q = supabase.from("bottles").select();\nawait q.limit(1); }`,
  ],
  [
    "a helper's parameter",
    `page(db.from("cellars").select(), 1);\n` +
      `export function list(supabase) { page(supabase.from("bottles").select(), 1); }\n` +
      `function page(query, n) { return query.range(0, n); }`,
  ],
];

/** `groups` filtered queries of `size` alternatives each, then one call that any of them reaches. */
function behind(groups: number): string {
  const any = (values: string[]): string => values.map((one) => `x ? ${one} : `).join("") + "null";
  const size = 40;
  const lines = Array.from(
    { length: groups },
    (_, i) =>
      `const s${i} = (${any(Array<string>(size).fill(`${CELLARS}.select()`))}).eq("id", 1);`,
  );
  const all = any(lines.map((_, i) => `s${i}`));
  return `${lines.join("\n")}\nconst q = ${all};\nawait q.limit(1);`;
}

describe("the object a code finding names", () => {
  test.each(LINKED)("is given for %s", async (_, statement, expected) => {
    expect(await reached(statement)).toEqual(expected);
  });

  test.each(UNLINKED)("is absent for %s", async (_, statement) => {
    const found = await findings(`${DB}${statement}\n`);
    expect(found.length).toBeGreaterThan(1);
    expect(found.filter((finding) => "reaches" in finding)).toEqual([]);
  });

  test.each(MERGED_UNLINKED)("is absent for %s", async (_, statements) => {
    expect(await reachedLast(statements)).toEqual([]);
  });

  test.each(MERGED_LINKED)("is given for %s", async (_, statements) => {
    expect(await reachedLast(statements)).toEqual(["table public.cellars"]);
  });

  test.each(LIMIT_UNRECOGNISED)(
    "is, as a documented limit, the recognised query's for %s shared with an unrecognised client",
    async (_, statements) => {
      expect(await reachedLast(statements)).toEqual(["table public.cellars"]);
    },
  );

  test("stops at the next finding once the deadline has passed while linking", async () => {
    const source = `${DB}${'await db.from("cellars").select();\n'.repeat(50)}`;
    const scan = await scanProject({ root: project(source), pack: codePack, ignore: [] });
    // Only linking asks a call what stands before it.
    let linked = 0;
    for (const call of scan.calls) {
      Object.defineProperty(call, "before", { get: () => void (linked += 1) });
    }
    const options: CodeOptions = {
      inline: true,
      refuses: () => false,
      check: () => {
        if (linked > 0) throw new Error("deadline");
      },
      database: { snapshot, pack: codePack },
    };
    const empty = { rules: [], findings: [] } as unknown as AuditReport;
    await expect(joinCode(empty, pack, scan, options)).rejects.toThrow("deadline");
    expect(linked).toBe(1);
  });

  test("looks back over a bounded number of calls", async () => {
    // One call for the last, one for each group and 40 behind each: 821, then 1231.
    expect(await reachedLast(behind(20))).toEqual(["table public.cellars"]);
    expect(await reachedLast(behind(30))).toEqual([]);
  });

  test.each(["db", "options"])(
    "is absent for a call without a schema when a factory is given %s",
    async (option) => {
      const source = `import { createClient } from "@supabase/supabase-js";
const db = createClient(process.env.URL, process.env.KEY, { ${option}: { schema: "sales" } });
await db.from("cellars").select();
await db.rpc("restock");
await db.schema("sales").from("orders").select();
await db.storage.from("labels").list();
${changes(`{ schema: "public", table: "bottles" }`)}
`;
      const found = await findings(source);
      const objects = found.flatMap(({ reaches }) => (reaches ? [shown(reaches)] : []));
      expect(objects.sort()).toEqual([
        "bucket labels",
        "table public.bottles",
        "table sales.orders",
      ]);
    },
  );

  test("is absent where the receiver is not known to be a client", async () => {
    const found =
      await findings(`export const read = (supabase) => supabase.from("cellars").select();
await supabase.storage.from("labels").list();
`);
    expect(found.some(({ confidence }) => confidence === "possible")).toBe(true);
    expect(found.filter((finding) => "reaches" in finding)).toEqual([]);
  });

  test("is absent for a name that may not be shown", async () => {
    const database = { snapshot, pack: { ...codePack, key_shapes: ["cellars"] } };
    expect(await reached(`await db.from("cellars").select();`, { database })).toEqual([]);
  });

  test("is absent against a pseudonymised snapshot, whose names the code does not have", async () => {
    const taken = pseudonymize(snapshot, keepFromPack(pack), new Uint8Array(32));
    const database = { snapshot: taken, pack: codePack };
    const statements = `await db.from("cellars").select();\nawait db.rpc("restock");`;
    expect(await reached(statements, { database })).toEqual([]);
  });

  test("leaves every other part of the findings as without a database", async () => {
    const source = `${DB}await db.from("cellars").select();\n`;
    const without = await findings(source, { database: undefined });
    const linked = await findings(source);
    expect(without.filter((finding) => "reaches" in finding)).toEqual([]);
    const stripped = linked.map((finding) => {
      const copy = { ...finding };
      delete copy.reaches;
      return copy;
    });
    expect(stripped).toEqual(without);
  });
});
