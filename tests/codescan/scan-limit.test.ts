import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { NO_PATTERNS } from "../../src/codescan/facts.ts";
import { scanProject } from "../../src/codescan/scan.ts";
import { loadCodePack } from "../../src/engine/pack.ts";

const limit = vi.hoisted(() => ({ nodes: 0, members: 1_000_000 }));
vi.mock("../../src/codescan/track.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/codescan/track.ts")>()),
  get MAX_PROJECT_NODES() {
    return limit.nodes;
  },
  get MAX_PROJECT_MEMBERS() {
    return limit.members;
  },
}));

const root = mkdtempSync(join(tmpdir(), "nightwell-limit-"));
afterEach(() => {
  limit.members = 1_000_000;
  rmSync(root, { recursive: true, force: true });
});

test("declared types count toward the project's limit", async () => {
  writeFileSync(join(root, "a.ts"), "export type Json = 1;\nexport type Database = 2;\n");
  const scan = async (names: string[]) => {
    const types = names.map((name) => ({ exact: name }));
    const patterns = { ...NO_PATTERNS, types };
    const result = await scanProject({ root, pack: loadCodePack().code, patterns, ignore: [] });
    return result.coverage.map((entry) => entry.status);
  };
  // The least limit that the file's other facts fit.
  while ((await scan([])).length > 0) limit.nodes++;
  expect(await scan(["Json"])).toEqual(["limit-exceeded"]);
});

/** A client made late in path order, and the files that import it or nothing. */
function writeProject(): void {
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `const v${i} = ${i};`);
  const write = (name: string, ...text: string[]) => {
    writeFileSync(join(root, name), text.join("\n"));
  };
  mkdirSync(root, { recursive: true });
  write("a.ts", ...lines(40));
  write("b.ts", ...lines(40));
  write("c.ts", 'import { db } from "./z.ts";', 'db.from("orders");');
  write(
    "y.vue",
    '<script setup lang="ts">',
    'import { db } from "./z.ts";',
    'db.from("items");',
    "</script>",
  );
  write(
    "z.ts",
    'import { createClient } from "@supabase/supabase-js";',
    'export const db = createClient("u", "k");',
  );
}

test(
  "past the limit, the files that make a client and then their importers are kept",
  { timeout: 60_000 },
  async () => {
    writeProject();
    const scan = async (nodes: number) => {
      limit.nodes = nodes;
      const result = await scanProject({ root, pack: loadCodePack().code, ignore: [] });
      const left = result.coverage.flatMap((entry) =>
        entry.detail?.includes(" in the project: ") ? [entry.detail.split(": ")[1]] : [],
      );
      return { result, left, called: result.calls.map((call) => call.file) };
    };
    const all = await scan(100_000);
    expect(all.left).toEqual([]);
    expect(all.called).toEqual(["c.ts", "y.vue"]);
    // The least limit under which only the two large files are left out.
    let least = 1;
    while ((await scan(least)).left.length > 2) least++;
    const cut = await scan(least);
    expect(cut.left).toEqual(["a.ts", "b.ts"]);
    expect(cut.called).toEqual(["c.ts", "y.vue"]);
    expect(cut.result.factories.map((one) => one.file)).toEqual(["z.ts"]);
    expect(cut.result.imports.map((one) => one.file)).toEqual(["z.ts"]);
    // One less: the last file of the second group goes before any of the rest comes in.
    expect((await scan(least - 1)).called).toEqual(["c.ts"]);
  },
);

const CLIENT = [
  'import { createClient } from "@supabase/supabase-js";',
  'export const db = createClient("u", "k");',
];
const constants = (count: number) => Array.from({ length: count }, (_, i) => `const v${i} = ${i};`);
const writeText = (name: string, lines: readonly string[]) => {
  writeFileSync(join(root, name), lines.join("\n"));
};

type Scanned = Awaited<ReturnType<typeof scanProject>>;
type Extra = Partial<Parameters<typeof scanProject>[0]>;

const omitted = (result: Scanned): string[] =>
  result.coverage.flatMap((entry) =>
    entry.detail?.includes(" in the project: ") ? [entry.detail.split(": ")[1] ?? ""] : [],
  );

/** The scan under the least limit that leaves out no more than these files. */
async function under(left: string[], extra: Extra = {}): Promise<Scanned> {
  const run = async (nodes: number) => {
    limit.nodes = nodes;
    return scanProject({ root, pack: loadCodePack().code, ignore: [], ...extra });
  };
  let low = 0;
  let high = 100_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (omitted(await run(middle)).every((path) => left.includes(path))) high = middle;
    else low = middle;
  }
  return run(high);
}

test(
  "a file that imports a client type from its package is kept before the rest",
  { timeout: 60_000 },
  async () => {
    mkdirSync(root, { recursive: true });
    writeText("a.ts", constants(40));
    writeText("z.ts", ['import type { SupabaseClient } from "typed-only";', "const one = 1;"]);
    const client_types = [{ package: "typed-only", name: "SupabaseClient" }];
    const result = await under(["a.ts"], { pack: { ...loadCodePack().code, client_types } });
    expect(omitted(result)).toEqual(["a.ts"]);
  },
);

test.each([
  ["imports", 'import "lodash";'],
  ["stars", 'export * from "lodash";'],
  ["directives", "// nightwell-ignore-next-line some-rule"],
])("%s count toward the project's limit", { timeout: 60_000 }, async (_, line) => {
  mkdirSync(root, { recursive: true });
  writeText(
    "a.ts",
    Array.from({ length: 60 }, () => line),
  );
  writeText("z.ts", CLIENT);
  limit.nodes = 50;
  const result = await scanProject({ root, pack: loadCodePack().code, ignore: [] });
  expect(omitted(result)).toEqual(["a.ts"]);
});

const sixty = (item: (i: number) => string, separator = ","): string =>
  Array.from({ length: 60 }, (_, i) => item(i)).join(separator);

/**
 * A name, a source with sixty of a list, a limit of entries that only the list could pass, and a limit
 * of members that only the list passes.
 */
const LISTS: [string, string, number, number][] = [
  ["the members of an object", `let x;\nconst o = {${sixty((i) => `a${i}: x`)}};`, 40, 50],
  // The union's sixty strings are nodes, and so entries; its sixty values are not.
  ["the values of a union", `let u = 0;\n${sixty((i) => `u = "s${i}";`, "")}`, 100, 50],
  ["the arguments of a call", `let x;\nf(${sixty(() => "x")});`, 40, 50],
  // Each parameter is a node, and a union that holds it: 123 entries, and 60 more members in the unions.
  ["the parameters of a function", `function f(${sixty((i) => `a${i}`)}) {}`, 150, 100],
  // Each member's value is a union, a node, that holds it: 66 entries, and 60 more members in the unions.
  ["the members of a class", `let x;\nclass C {${sixty((i) => `a${i} = x;`, "")}}`, 100, 100],
];

/** `a.ts` with a long list, before a client. */
async function scanList(text: string): Promise<Scanned> {
  mkdirSync(root, { recursive: true });
  writeText("a.ts", [text]);
  writeText("z.ts", [...CLIENT, 'db.from("orders");']);
  return scanProject({ root, pack: loadCodePack().code, ignore: [] });
}

test.each(LISTS)(
  "%s count toward the project's limit of members",
  { timeout: 60_000 },
  async (_, text, __, members) => {
    limit.nodes = 1000;
    limit.members = members;
    const result = await scanList(text);
    expect(result.coverage.map((entry) => entry.detail)).toEqual([
      `over ${members} members in the project: a.ts`,
    ]);
    expect(result.calls.map((one) => one.file)).toEqual(["z.ts"]);
  },
);

test.each(LISTS)(
  "%s spend nothing of the limit of entries",
  { timeout: 60_000 },
  async (_, text, entries) => {
    limit.nodes = entries;
    const result = await scanList(text);
    expect(result.coverage).toEqual([]);
  },
);

test("what is kept stays in path order", { timeout: 60_000 }, async () => {
  mkdirSync(root, { recursive: true });
  writeText("a.ts", ['import "lodash";']);
  writeText("b.ts", constants(40));
  writeText("z.ts", CLIENT);
  const result = await under(["b.ts"]);
  expect(omitted(result)).toEqual(["b.ts"]);
  expect(result.imports.map((one) => one.file)).toEqual(["a.ts", "z.ts"]);
});

test(
  "a component that was partly kept is parsed again, each block at its lines",
  { timeout: 60_000 },
  async () => {
    mkdirSync(root, { recursive: true });
    writeText("a.ts", constants(3));
    const client = CLIENT.map((line) => line.replace("export ", ""));
    writeText("y.vue", [
      '<script lang="ts">',
      ...client,
      'db.from("orders");',
      "</script>",
      '<script setup lang="ts">',
      ...client,
      'db.from("items");',
      ...constants(20),
      "</script>",
    ]);
    const result = await under(["a.ts"]);
    expect(omitted(result)).toEqual(["a.ts"]);
    expect(result.calls.map((one) => [one.file, one.line])).toEqual([
      ["y.vue", 4],
      ["y.vue", 9],
    ]);
    expect(result.code?.files).toEqual({ parsed: 2, failed: 0, skipped: 0 });
  },
);

test("the environment files fill what the dropped files leave", { timeout: 60_000 }, async () => {
  mkdirSync(root, { recursive: true });
  writeText("a.ts", constants(40));
  writeText("z.ts", CLIENT);
  writeText(".env", ["FIRST=1"]);
  const result = await under(["a.ts"]);
  expect(omitted(result)).toEqual(["a.ts"]);
  expect(result.environment.map((one) => one.file)).toContain(".env");
});

/** Rewrites a file when the scan has parsed every file once and chooses what to keep. */
function between(change: () => void): () => void {
  let done = false;
  return () => {
    if (done || !new Error().stack?.includes("chooseKept")) return;
    done = true;
    change();
  };
}

test.each([
  [
    "no longer parses",
    () => {
      writeText("z.ts", [...CLIENT, "const ("]);
    },
    "syntax error",
    "failed",
  ],
  [
    "is gone",
    () => {
      rmSync(join(root, "z.ts"));
    },
    "",
    "skipped",
  ],
])(
  "a file that %s when it is parsed again is a gap, and counted once",
  { timeout: 60_000 },
  async (_, change, wording, counted) => {
    mkdirSync(root, { recursive: true });
    writeText("a.ts", constants(40));
    writeText("z.ts", [...CLIENT, 'db.from("orders");', ...constants(5)]);
    // z.ts does not fit after a.ts in path order, so it is parsed again.
    const whole = await under(["a.ts"]);
    expect(whole.calls).toHaveLength(1);
    writeText("z.ts", [...CLIENT, 'db.from("orders");', ...constants(5)]);
    // The limit that `under` settled on still holds.
    const pack = loadCodePack().code;
    const result = await scanProject({ root, pack, ignore: [], check: between(change) });
    expect(result.status).toBe("incomplete");
    const named = result.coverage.filter((entry) => entry.detail?.includes("z.ts"));
    expect(named).toHaveLength(1);
    expect(named[0]?.detail).toContain(wording);
    expect(result.code?.files).toEqual({ parsed: 1, failed: 0, skipped: 0, [counted]: 1 });
  },
);

test(
  "a block that failed before is told and counted once after a second pass",
  { timeout: 60_000 },
  async () => {
    mkdirSync(root, { recursive: true });
    writeText("a.ts", constants(40));
    writeText("y.vue", [
      "<script>",
      ...CLIENT.map((line) => line.replace("export ", "")),
      "</script>",
      "<script setup>",
      "const (",
      "</script>",
    ]);
    const result = await under(["a.ts"]);
    const named = result.coverage.filter((entry) => entry.detail?.includes("y.vue"));
    expect(named).toHaveLength(1);
    expect(result.code?.files).toEqual({ parsed: 1, failed: 1, skipped: 0 });
  },
);

test("a file left out for a limit of the project is not read", { timeout: 60_000 }, async () => {
  mkdirSync(root, { recursive: true });
  writeText("a.ts", constants(40));
  writeText("z.ts", CLIENT);
  const result = await under(["a.ts"]);
  expect(result.skipReason("a.ts")).toBe("not-read");
  expect(result.skipReason("z.ts")).toBeNull();
});
