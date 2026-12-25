import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { scanProject } from "../../src/codescan/scan.ts";
import { joinCode, literalPatterns } from "../../src/engine/code.ts";
import { MAX_TEXT_LENGTH } from "../../src/codescan/facts.ts";
import { loadCodePack } from "../../src/engine/pack.ts";
import { analyze, loadRulePack, render } from "../../src/index.ts";
import { completeSnapshot } from "../cli/harness.ts";
import type { AuditReport } from "../../src/model/report.ts";
import type { RulePack } from "../../src/model/rule.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "nightwell-portable-"));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const EMPTY = { rules: [], findings: [] } as unknown as AuditReport;
const builtIn = loadRulePack();

async function read(files: Record<string, string>, pack: RulePack = builtIn) {
  const scanned = await scanProject({
    root: tree(files),
    pack: loadCodePack().code,
    patterns: literalPatterns(pack),
    ignore: [],
  });
  const { report } = await joinCode(EMPTY, pack, scanned, { inline: true, refuses: () => false });
  return { scanned, findings: report.findings };
}

const DRIVER = "code.portable.driver";
const TYPES = "code.portable.generated-types";
const of = async (rule: string, files: Record<string, string>) =>
  (await read(files)).findings.filter((one) => one.rule_id === rule);

describe("code.portable.driver", () => {
  test.each([
    ['import x from "pg";', "pg"],
    ['import { a } from "drizzle-orm/pg-core";', "drizzle-orm"],
    ['import k from "npm:kysely@0.27.2";', "kysely"],
    ['import { Client } from "jsr:@db/postgres@^0.19";', "@db/postgres"],
    ['import p from "https://esm.sh/postgres@3.4.5";', "postgres"],
    ['const { PrismaClient } = require("@prisma/client");', "@prisma/client"],
    ['const a = await import("@prisma/adapter-pg");', "@prisma/adapter-pg"],
    ['export * from "@vercel/postgres-kysely";', "@vercel/postgres-kysely"],
  ])("%s", async (source, name) => {
    const [one, ...more] = await of(DRIVER, { "a.ts": source });
    expect(more).toEqual([]);
    expect(one).toMatchObject({
      category: "data-access-path",
      severity: "portable",
      tie_kind: null,
      confidence: "probable",
      subject: { kind: "code-import" },
    });
    expect(one?.message).toContain(`imports the package ${name}.`);
  });

  test("other packages and paths are not it", async () => {
    const source = ["pg-format", "postgres-array", "./pg", "@vercel/postgres", "kysely-x"]
      .map((name, at) => `import x${at.toString()} from "${name}";`)
      .join("\n");
    expect(await of(DRIVER, { "a.ts": source })).toEqual([]);
  });

  test("an external pack's rule takes a package the built-in pack does not know", async () => {
    const pack = external({ "imports-package": { exact: "slonik" } });
    const { findings } = await read({ "a.ts": 'import s from "slonik";' }, pack);
    expect(findings.map((one) => one.rule_id)).toEqual(["code.team.one"]);
  });
});

function external(match: unknown): RulePack {
  const rule = {
    id: "code.team.one",
    title: "Team rule",
    area: "database",
    category: "data-access-path",
    severity: "portable",
    tie_kind: null,
    status: "stable",
    since: "1.0.0",
    verified: "2026-12-02",
    component: { name: "c", licence: "l" },
    rationale: "r",
    resolution: "s",
    message: "{subject} has {matched}",
    sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
    match,
  };
  const manifest = {
    schema_version: 1,
    name: "team-rules",
    pack_version: "1.0.0",
    pack_format_version: 1,
    files: ["team.yaml"],
  };
  // JSON is YAML.
  const dir = tree({
    "manifest.yaml": JSON.stringify(manifest),
    "team.yaml": JSON.stringify({ schema_version: 1, family: "portable", rules: [rule] }),
  });
  return loadRulePack({ external: dir });
}

const BOTH = "export type Json = string;\nexport interface Database {}\n";

describe("code.portable.generated-types", () => {
  test.each([
    ["type and interface", BOTH],
    ["export clause", "type Json = string;\ninterface Database {}\nexport { Json, Database };"],
    ["type-only clause", "type Json = 1;\ntype Database = 2;\nexport type { Json, Database };"],
    ["renamed on export", "type A = 1;\ntype B = 2;\nexport { A as Json, B as Database };"],
    ["ambient", "export declare type Json = 1;\nexport declare interface Database {}"],
  ])("%s", async (_, source) => {
    const [one, ...more] = await of(TYPES, { "a.ts": source });
    expect(more).toEqual([]);
    expect(one).toMatchObject({
      category: "generated-artefact",
      severity: "portable",
      tie_kind: null,
      confidence: "probable",
      subject: { kind: "source-file", name: "Database, Json", parent: "a.ts" },
      location: { file: "a.ts", symbol: null },
      evidence: { matched: "Database, Json" },
      message: "Database, Json in a.ts: the file declares both types.",
    });
  });

  test("a declaration file and a component's script block are read too", async () => {
    const files = { "a.d.ts": BOTH, "B.vue": `<script setup lang="ts">\n${BOTH}</script>\n` };
    const found = await of(TYPES, files);
    expect(found).toMatchObject([
      { location: { file: "a.d.ts", line: 1 } },
      { location: { file: "B.vue", line: 2 } },
    ]);
  });

  test.each([
    ["only Database", "export interface Database {}"],
    ["Json re-exported", 'export type { Json } from "./x";\nexport interface Database {}'],
    [
      "Json imported",
      'import type { Json } from "./x";\nexport type Database = 1;\nexport { Json };',
    ],
    ["not exported", "type Json = 1;\ninterface Database {}"],
    ["namespace members", `export namespace N { ${BOTH} }`],
    ["declare global", "export {};\ndeclare global { type Json = 1; interface Database {} }"],
    ["declare module", `declare module "m" { ${BOTH} }`],
    ["a value named Json", "export const Json = 1;\nexport interface Database {}"],
    ["a class", "export class Json {}\nexport interface Database {}"],
    ["other names", "export type JSON = 1;\nexport type Databases = 2;"],
  ])("%s is no finding", async (_, source) => {
    expect(await of(TYPES, { "a.ts": source })).toEqual([]);
  });

  test("the two declared in two files are no finding", async () => {
    const files = { "a.ts": "export type Json = 1;", "b.ts": "export type Database = 2;" };
    expect(await of(TYPES, files)).toEqual([]);
  });

  test("lines inserted above move the finding and not its id", async () => {
    const [before] = await of(TYPES, { "a.ts": BOTH });
    const [after] = await of(TYPES, { "a.ts": `export type Other = 1;\n\n${BOTH}` });
    expect([before, after]).toMatchObject([{ location: { line: 1 } }, { location: { line: 3 } }]);
    expect(after?.id).toBe(before?.id);
  });

  test("an external pack's own declares-type rule works, and keeps no name from the file", async () => {
    const pack = external({ "declares-type": { prefix: "Ledger" } });
    const { findings } = await read({ "a.ts": "export type LedgerRow = 1;" }, pack);
    expect(findings).toMatchObject([{ rule_id: "code.team.one", subject: { name: "Ledger" } }]);
    expect(JSON.stringify(findings)).not.toContain("LedgerRow");
  });

  const A = { "declares-type": { exact: "A" } };
  const B = { "declares-type": { exact: "B" } };
  const AB = "export type A = 1;\nexport type B = 2;\n";
  const team = async (match: unknown, files: Record<string, string>) =>
    (await read(files, external(match))).findings
      .filter((one) => one.rule_id === "code.team.one")
      .map((one) => `${one.subject.parent ?? ""}: ${one.subject.name}`);

  test("a rule held by `not` alone finds nothing", async () => {
    expect(await team({ not: A }, { "a.ts": BOTH })).toEqual([]);
  });

  test("`not` and `project-path` narrow the files", async () => {
    const files = { "a.ts": "export type A = 1;", "b.ts": AB };
    expect(await team({ all: [A, { not: B }] }, files)).toEqual(["a.ts: A"]);
    expect(await team({ all: [A, { "project-path": { exact: "b.ts" } }] }, files)).toEqual([
      "b.ts: A",
    ]);
  });

  test("a branch that does not hold still names what it looks for", async () => {
    const match = { any: [{ all: [A, { "project-path": { prefix: "zz" } }] }, B] };
    expect(await team(match, { "a.ts": AB })).toEqual(["a.ts: A, B"]);
  });

  test("a type exported under a quoted name is seen", async () => {
    const source = 'type A = 1;\nexport { type A as "Json" };\nexport interface Database {}';
    expect(await of(TYPES, { "a.ts": source })).toHaveLength(1);
  });

  test("a local type beside a re-export of its name is not exported", async () => {
    const source = 'type Json = 1;\nexport type { Json } from "./x";\nexport interface Database {}';
    const { scanned } = await read({ "a.ts": source });
    expect(scanned.coverage).toEqual([]);
    expect(await of(TYPES, { "a.ts": source })).toEqual([]);
  });

  test("the first of merged declarations is the place", async () => {
    const source = [
      "export interface Database { a: 1 }",
      "export type Json = 1;",
      "export interface Database { b: 2 }",
    ].join("\n");
    expect(await of(TYPES, { "a.ts": source })).toMatchObject([{ location: { line: 1 } }]);
  });

  test("the first type a pattern takes is the first declared, not the first exported", async () => {
    const pack = external({ "declares-type": { prefix: "Row" } });
    const source = "type RowA = 1;\ntype RowB = 2;\nexport { RowB, RowA };";
    const { scanned } = await read({ "a.ts": source }, pack);
    expect(scanned.declared).toMatchObject([{ types: [{ name: "RowA", line: 1 }] }]);
  });

  test("a type name too long to keep is dropped", async () => {
    const match = { "declares-type": { prefix: "L" } };
    const source = `export type L${"x".repeat(MAX_TEXT_LENGTH)} = 1;`;
    expect(await team(match, { "a.ts": source })).toEqual([]);
  });

  test("a file of many declarations is bounded", async () => {
    const many = Array.from({ length: 20_000 }, (_, at) => `export type T${at.toString()} = 1;`);
    const pack = external({ "declares-type": { prefix: "T" } });
    const started = performance.now();
    const { scanned } = await read({ "a.ts": `${many.join("\n")}\n${BOTH}` }, pack);
    const took = performance.now() - started;
    expect(took).toBeLessThan(10_000);
    expect(scanned.declared).toEqual([
      {
        file: "a.ts",
        types: [
          { name: "T0", line: 1, column: 8 },
          { name: "Json", line: 20_001, column: 8 },
          { name: "Database", line: 20_002, column: 8 },
        ],
      },
    ]);
  });
});

test("a portable code finding is counted apart, in no tie total, in both report forms", async () => {
  const base = analyze(completeSnapshot(), builtIn);
  const scanned = await scanProject({
    root: tree({ "a.ts": `import p from "pg";\n${BOTH}` }),
    pack: loadCodePack().code,
    patterns: literalPatterns(builtIn),
    ignore: [],
  });
  const options = { inline: true, refuses: () => false };
  const { report } = await joinCode(base, builtIn, scanned, options);
  const total = (one: AuditReport): number[] => {
    const text = render(one, "terminal", { width: 100 });
    const row = text.split("\n").find((line) => line.startsWith("  total")) ?? "";
    return [...row.matchAll(/\d+/g)].map(([digits]) => Number(digits));
  };
  const [before, after] = [total(base), total(report)];
  expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
  expect(after.at(-1)).toBe((before.at(-1) ?? 0) + 2);
  const json = JSON.parse(render(report, "json")) as AuditReport;
  const added = json.findings.filter((one) => one.location.input === "code");
  expect(added.map((one) => [one.severity, one.tie_kind])).toEqual([
    ["portable", null],
    ["portable", null],
  ]);
});
