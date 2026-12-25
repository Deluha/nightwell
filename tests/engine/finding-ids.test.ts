// A code finding's id holds no line: it stays where lines are added or the source is formatted anew.
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { scanProject } from "../../src/codescan/scan.ts";
import { joinCode, literalPatterns } from "../../src/engine/code.ts";
import { loadCodePack, loadRulePack } from "../../src/engine/pack.ts";
import type { Finding } from "../../src/model/finding.ts";
import type { AuditReport } from "../../src/model/report.ts";

// The last test scans the fixture's code twice.
vi.setConfig({ testTimeout: 30_000 });

const root = mkdtempSync(join(tmpdir(), "nightwell-ids-"));
let made = 0;
const pack = loadRulePack();
const codePack = loadCodePack().code;
const patterns = literalPatterns(pack);
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const directory = (): string => join(root, String((made += 1)));

async function scanned(dir: string): Promise<Finding[]> {
  const scan = await scanProject({ root: dir, pack: codePack, patterns, ignore: [] });
  const empty = { rules: [], findings: [] } as unknown as AuditReport;
  const options = { inline: true, refuses: () => false };
  return (await joinCode(empty, pack, scan, options)).report.findings;
}

async function written(files: Record<string, string>): Promise<Finding[]> {
  const dir = directory();
  mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return scanned(dir);
}

const ids = (findings: readonly Finding[]): string[] => findings.map(({ id }) => id).sort();
const places = (findings: readonly Finding[]): string =>
  JSON.stringify(findings.map(({ id, location }) => [id, location]).sort());

const SOURCES = {
  "app.ts": `import { createClient } from "@supabase/supabase-js";
import { createClientComponentClient } from "@supabase/auth-helpers-nextjs";
const db = createClient("https://example.supabase.co", process.env.SUPABASE_ANON_KEY);
export async function load() {
  await db.from("cellars").select("id, bottles(name)");
  await db.from("cellars").select("id");
  return db.storage.from("labels").download("a");
}
`,
  "types.ts": `export type Json = string;
export type Database = {
  public: {
    Tables: { cellars: { Row: { id: number } } };
    Views: {};
    Functions: {};
    Enums: {};
    CompositeTypes: {};
  };
};
`,
};

const REFORMATTED = {
  "app.ts": `import {
    createClient
} from '@supabase/supabase-js'
import { createClientComponentClient } from '@supabase/auth-helpers-nextjs'
const db = createClient(
    'https://example.supabase.co',
    process.env.SUPABASE_ANON_KEY
)
export async function load()
{
    await db
        .from('cellars')
        .select('id, bottles(name)')
    await db.from(
        'cellars'
    ).select('id')
    return db
        .storage
        .from('labels')
        .download('a')
}
`.replaceAll("\n", "\r\n"),
  "types.ts": `export type Json =
    string
export type Database =
{
    public:
    {
        Tables: { cellars: { Row: { id: number } } }
        Views: {}
        Functions: {}
        Enums: {}
        CompositeTypes: {}
    }
}
`.replaceAll("\n", "\r\n"),
};

const spaced = (text: string): string => `// a\n\n// b\n\n${text.replaceAll("\n", "\n\n// c\n")}`;

describe("the id of a code finding", () => {
  test("covers calls, imports, literals, declared types and files", async () => {
    const found = await written(SOURCES);
    const rules = new Set(found.map(({ rule_id }) => rule_id));
    for (const id of [
      "code.data.query",
      "code.client.superseded-helper",
      "code.gateway.host",
      "code.portable.generated-types",
    ]) {
      expect(rules).toContain(id);
    }
  });

  const spacedAll = Object.fromEntries(
    Object.entries(SOURCES).map(([name, text]) => [name, spaced(text)]),
  );
  test.each([
    ["with blank and comment lines", spacedAll],
    ["formatted anew", REFORMATTED],
  ])("stays the same %s", async (_, changed) => {
    const before = await written(SOURCES);
    const after = await written(changed);
    expect(ids(after)).toEqual(ids(before));
    expect(places(after)).not.toBe(places(before));
  });

  test("stays the same over the fixture's code with lines put in front", async () => {
    const marks = new Map([
      ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".dart", ".swift", ".kt"].map(
        (extension) => [extension, "//\n\n"] as const,
      ),
      [".py", "#\n\n"] as const,
      [".toml", "#\n\n"] as const,
      [".sql", "--\n\n"] as const,
    ]);
    const copy = (): string => {
      const dir = directory();
      cpSync("fixture", dir, {
        recursive: true,
        filter: (source) => !basename(source).startsWith(".env"),
      });
      return dir;
    };
    const original = copy();
    const moved = copy();
    for (const name of readdirSync(moved, { recursive: true, encoding: "utf8" })) {
      const mark = marks.get(extname(name));
      if (mark === undefined) continue;
      const path = join(moved, name);
      writeFileSync(path, mark + readFileSync(path, "utf8"));
    }
    const before = await scanned(original);
    const after = await scanned(moved);
    expect(before.length).toBeGreaterThan(20);
    expect(ids(after)).toEqual(ids(before));
    expect(places(after)).not.toBe(places(before));
  });
});
