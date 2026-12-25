// The built-in environment and gateway rules over small projects.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { extractFacts } from "../../src/codescan/extract.ts";
import { scanProject, type ScanOptions } from "../../src/codescan/scan.ts";
import { parseSource } from "../../src/codescan/syntax.ts";
import { joinCode, literalPatterns } from "../../src/engine/code.ts";
import { loadCodePack } from "../../src/engine/pack.ts";
import { loadRulePack } from "../../src/index.ts";
import type { Finding } from "../../src/model/finding.ts";
import type { AuditReport } from "../../src/model/report.ts";
import type { RulePack } from "../../src/model/rule.ts";
import { capture } from "../cli/harness.ts";

const codePack = loadCodePack().code;
const builtIn = loadRulePack();
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;
function tree(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), "nightwell-gateway-"));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const scan = (files: Files, pack: RulePack = builtIn, extra: Partial<ScanOptions> = {}) =>
  scanProject({
    root: tree(files),
    pack: codePack,
    patterns: literalPatterns(pack),
    ignore: [],
    ...extra,
  });

const EMPTY = { rules: [], findings: [] } as unknown as AuditReport;
async function findings(files: Files, pack: RulePack = builtIn): Promise<Finding[]> {
  const joined = await joinCode(EMPTY, pack, await scan(files, pack), {
    inline: true,
    refuses: (name) => name.includes("HIDDEN"),
  });
  return joined.report.findings.filter((one) => /^code\.(env|gateway|team)\./.test(one.rule_id));
}
const told = async (files: Files): Promise<string[]> =>
  (await findings(files))
    .map((one) => {
      const { file, line } = one.location as { file: string; line: number };
      return `${file}:${String(line)} ${one.rule_id} ${one.evidence.matched} ${one.confidence}`;
    })
    .sort();
const one = async (code: string): Promise<string[]> =>
  (await told({ "a.ts": code })).map((line) => line.slice("a.ts:".length));

const PROJECT = "code.env.project-variable";
const INJECTED = "code.env.injected-variable";

describe("environment names", () => {
  test.each([
    "process.env.SUPABASE_URL;",
    'process.env["SUPABASE_URL"];',
    "const { SUPABASE_URL: url } = process.env;",
    "const env = process.env; env.SUPABASE_URL;",
    "import.meta.env.SUPABASE_URL;",
    "const { SUPABASE_URL } = import.meta.env;",
    "Bun.env.SUPABASE_URL;",
    'Deno.env.get("SUPABASE_URL");',
    'const env = Deno.env; env.get("SUPABASE_URL");',
    'import { SUPABASE_URL } from "$env/static/private";',
    'import { env } from "$env/dynamic/private"; env.SUPABASE_URL;',
    'import * as all from "$env/dynamic/public"; all.env.SUPABASE_URL;',
    'import * as all from "$env/static/public"; all.SUPABASE_URL;',
    'import process from "node:process"; process.env.SUPABASE_URL;',
  ])("%s is one read", async (code) => {
    expect(await one(code)).toEqual([`1 ${PROJECT} SUPABASE_URL probable`]);
  });

  test.each([
    "config.env.SUPABASE_URL;",
    "process.environment.SUPABASE_URL;",
    'cache.get("SUPABASE_URL");',
    "const process = { env: {} }; process.env.SUPABASE_URL;",
    'import { SUPABASE_URL } from "./env";',
    "process.env.DATABASE_URL; process.env.NEXT_PUBLIC_API_URL; process.env.MYSUPABASE_URL;",
    "process.env[name];",
  ])("%s is none", async (code) => {
    expect(await one(code)).toEqual([]);
  });

  test("a read in a function is of the injected name or of a project name, never both", async () => {
    const code = "Deno.env.get('SUPABASE_URL');\nDeno.env.get('SUPABASE_OWN');";
    expect(await told({ "apps/x/supabase/functions/f/index.ts": code })).toEqual([
      `apps/x/supabase/functions/f/index.ts:1 ${INJECTED} SUPABASE_URL certain`,
      `apps/x/supabase/functions/f/index.ts:2 ${PROJECT} SUPABASE_OWN probable`,
    ]);
    expect(await told({ "lib/index.ts": code })).toEqual([
      `lib/index.ts:1 ${PROJECT} SUPABASE_URL probable`,
      `lib/index.ts:2 ${PROJECT} SUPABASE_OWN probable`,
    ]);
  });

  test("names of environment files are read, and an ignored file is not opened", async () => {
    const files = {
      ".env": "export SUPABASE_A=1\n",
      "web/.env.local": "OTHER=1\nNEXT_PUBLIC_SUPABASE_B=2\n",
      "old/.env": "SUPABASE_C=1\n",
      ".gitignore": "old/\n",
      "env.txt": "SUPABASE_D=1\n",
    };
    expect(await told(files)).toEqual([
      `.env:1 ${PROJECT} SUPABASE_A probable`,
      `web/.env.local:2 ${PROJECT} NEXT_PUBLIC_SUPABASE_B probable`,
    ]);
  });

  test("a name that may not be shown is told as ?", async () => {
    expect(await one("process.env.SUPABASE_HIDDEN;")).toEqual([`1 ${PROJECT} ? probable`]);
  });

  test.each([
    ["a sentence", "SUPABASE_KEY is Zebra7Quokka, do not share"],
    ["an =", "SUPABASE_KEY=Zebra7Quokka"],
    ["a newline", "SUPABASE_KEY\\nZebra7Quokka"],
    ["an ESC", "SUPABASE_\u001b[2JZebra7Quokka"],
  ])("a string with %s used as a name is told as ?", async (_, name) => {
    const code = `Deno.env.get("${name}");\nprocess.env["${name}"];`;
    const found = await findings({ "a.ts": code });
    expect(found.map((each) => [each.subject.name, each.evidence.matched])).toEqual([
      ["?", "?"],
      ["?", "?"],
    ]);
    expect(JSON.stringify(found)).not.toContain("Zebra7Quokka");
    for (const format of ["json", "terminal"]) {
      const result = await capture(["audit", "--format", format, "--verbose"], {
        cwd: tree({ "a.ts": code }),
      });
      expect(result.out).toContain("code.env.project-variable");
      expect(result.out + result.err).not.toContain("Zebra7Quokka");
    }
  });

  const DENO = "declare const Deno: { env: { get(key: string): string | undefined } };\n";
  test.each([
    ["declare const Deno", `${DENO}Deno.env.get("SUPABASE_URL");`],
    ["declare let Deno: any", 'declare let Deno: any;\nDeno.env.get("SUPABASE_URL");'],
    ["declare const process", "declare const process: { env: any };\nprocess.env.SUPABASE_URL;"],
    ["declare let process", "declare let process: NodeJS.Process;\nprocess.env.SUPABASE_URL;"],
    ["an exported one", "export declare const process: any;\nprocess.env.SUPABASE_URL;"],
    ["declare global", "declare global { const Deno: any }\nDeno.env.get('SUPABASE_URL');"],
    [
      "declare namespace",
      "declare namespace Deno { const env: any }\nDeno.env.get('SUPABASE_URL');",
    ],
    ["declare function", "declare function process(): void;\nprocess.env.SUPABASE_URL;"],
  ])("%s does not hide the runtime's own name", async (_, code) => {
    expect(await told({ "lib/a.ts": code })).toEqual([
      `lib/a.ts:2 ${PROJECT} SUPABASE_URL probable`,
    ]);
    const inside = "supabase/functions/f/index.ts";
    expect(await told({ [inside]: code })).toEqual([
      `${inside}:2 ${INJECTED} SUPABASE_URL certain`,
    ]);
  });
});

const REST = "https://abc.supabase.co/rest/v1/bottles";
const HOST = "1 code.gateway.host *.supabase.co certain";

describe("gateway requests", () => {
  test("a host, a key prefix and a pooler host are certain", async () => {
    expect(await one('const a = "https://abc.supabase.co";')).toEqual([HOST]);
    expect(await one('const a = "sb_secret_x";')).toEqual([
      "1 code.gateway.key-prefix sb_secret_ certain",
    ]);
    expect(await one("const a = `aws-0-${region}.pooler.supabase.com`;")).toEqual([
      "1 code.gateway.pooler-host *.pooler.supabase.com certain",
    ]);
  });

  test.each([
    "fetch(`${base}/rest/v1/x`);",
    'fetch("/rest/v1/x", { headers: { accept: "a" } });',
    'fetch("/rest/v1/x", options);',
    'const path = "/rest/v1/x";',
  ])("%s is a probable path", async (code) => {
    expect(await one(code)).toEqual(["1 code.gateway.path /rest/v1 probable"]);
  });

  test.each([
    'fetch("/rest/v1/x", { headers: { apikey: key } });',
    'fetch("/rest/v1/x", { headers: { ApiKey: key } });',
    'fetch("/rest/v1/x", { headers: new Headers({ apikey: key }) });',
    'const headers = { apikey: key }; fetch("/rest/v1/x", { headers });',
    'const base = { apikey: key }; fetch("/rest/v1/x", { headers: { ...base } });',
    'fetch(new URL("/rest/v1/x", base), { headers: { apikey: key } });',
    'fetch(new Request("/rest/v1/x"), { headers: { apikey: key } });',
  ])("%s is one certain path", async (code) => {
    expect(await one(code)).toEqual(["1 code.gateway.path /rest/v1 certain"]);
  });

  test("a template that is a hole and the rest of a host names that host", async () => {
    expect(await one("const a = `${ref}.supabase.co`;")).toEqual([HOST]);
    expect(await one("const a = `${region}.pooler.supabase.com`;")).toEqual([
      "1 code.gateway.pooler-host *.pooler.supabase.com certain",
    ]);
    expect(await one("fetch(`${base}/rest/v1/x`);")).toEqual([
      "1 code.gateway.path /rest/v1 probable",
    ]);
  });

  test.each(["o", "{ ...o }"])(
    "20,000 requests that share %s of 20,000 keys are read in time",
    (options) => {
      const keys = Array.from({ length: 20_000 }, (_, at) => `k${String(at)}: 1`).join(",");
      const code = [
        `const o = { headers: { ${keys}, apikey: key } };`,
        ...Array.from({ length: 20_000 }, () => `fetch("/rest/v1/x", ${options});`),
      ].join("\n");
      const started = performance.now();
      const result = extractFacts(parseSource(code, "ts"), literalPatterns(builtIn));
      const taken = performance.now() - started;
      expect(result.literals).toHaveLength(20_000);
      expect(result.literals.every((each) => each.headers.includes("apikey"))).toBe(true);
      expect(taken).toBeLessThan(5_000);
    },
  );

  test("a URL with a host and a path gives one finding of each rule", async () => {
    expect(await one(`fetch("${REST}");`)).toEqual([
      "1 code.gateway.host *.supabase.co certain",
      "1 code.gateway.path /rest/v1 probable",
    ]);
  });

  test("ids do not change when lines are inserted above", async () => {
    const code = `fetch("${REST}");\nprocess.env.SUPABASE_URL;\n`;
    const ids = async (text: string) =>
      (await findings({ "a.ts": text })).map((found) => found.id).sort();
    const before = await ids(code);
    expect(before).toHaveLength(3);
    expect(new Set(before).size).toBe(3);
    expect(await ids(`\n\nconst other = 1;\n${code}`)).toEqual(before);
  });

  test("an external pack's own url-literal rule works", async () => {
    const rule = builtIn.rules.find((candidate) => candidate.id === "code.gateway.host");
    const external = tree({
      "manifest.yaml": JSON.stringify({
        schema_version: 1,
        name: "team-rules",
        pack_version: "1.0.0",
        pack_format_version: 1,
        files: ["team.yaml"],
      }),
      "team.yaml": JSON.stringify({
        schema_version: 1,
        family: "gateway",
        rules: [
          {
            ...rule,
            id: "code.team.host",
            match: { "url-literal": { host: "*.example.org", path: "/api" } },
          },
        ],
      }),
    });
    const pack = loadRulePack({ external });
    const found = await findings(
      { "a.ts": 'const a = "https://x.example.org/api/y";\nconst b = "https://x.example.org/b";' },
      pack,
    );
    expect(found.map((each) => `${each.rule_id} ${each.evidence.matched}`)).toEqual([
      "code.team.host *.example.org/api",
    ]);
  });
});

describe("secrets", () => {
  const { canaries } = JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as {
    canaries: { id: string; value: string }[];
  };
  const canary = (id: string): string => canaries.find((each) => each.id === id)?.value ?? "";
  const SECRET = canary("platform-secret-key");
  const PUBLISHABLE = canary("platform-publishable-key");
  const PASSWORD = canary("dictionary-word");
  const VALUE = canary("high-entropy");
  const files: Files = {
    "a.ts": [
      `const key = "${SECRET}";`,
      `const db = "${canary("db-connection-string")}";`,
      `const password = "${PASSWORD}";`,
      `fetch("${REST}?k=${VALUE}", { headers: { apikey: "${PUBLISHABLE}", x: "${VALUE}" } });`,
      "process.env.SUPABASE_URL;",
    ].join("\n"),
    "broken.ts": `const key = "${SECRET}";\nconst x = "${VALUE}" (((`,
    ".env": `SUPABASE_KEY=${SECRET}\nSUPABASE_PASSWORD="${PASSWORD}\nSUPABASE_LINE=${VALUE}"\n`,
    "supabase/.env": `export OTHER=${VALUE}\nSUPABASE_B='${PUBLISHABLE}\n`,
  };
  const parts = [SECRET, PUBLISHABLE, PASSWORD, VALUE, "NIGHTWELLCANARY", "nwc_", "cellardoor"];

  test("none is in the report, the terminal or the warnings", async () => {
    expect(parts.every((part) => part.length > 3)).toBe(true);
    for (const format of ["json", "terminal"]) {
      const result = await capture(["audit", "--format", format, "--verbose"], {
        cwd: tree(files),
      });
      expect(result.out).toContain("code.env.project-variable");
      for (const part of parts) expect(result.out + result.err).not.toContain(part);
    }
  });

  test("none is in what the scan says of literals and names, or in its gaps", async () => {
    const result = await scan(files);
    expect(result.coverage.map((each) => each.detail).sort()).toHaveLength(2);
    expect(result.literals.length).toBeGreaterThan(0);
    const { literals, environment, coverage } = result;
    const text = JSON.stringify({ literals, environment, coverage });
    for (const part of parts) expect(text).not.toContain(part);
    expect(environment.map((each) => each.variable)).not.toContain("SUPABASE_LINE");
  });
});

test("a check that throws while environment files are read ends the scan", async () => {
  const check = () => {
    if (new Error().stack?.includes("readEnvironmentFiles")) throw new Error("stop reading");
  };
  await expect(scan({ ".env": "A=1\n" }, builtIn, { check })).rejects.toThrow("stop reading");
});
