// R9 and R10 for a project's code, end to end: every secret canary planted wherever the code scan
// reads, and names that hold what a terminal or a page would act on.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { capture, tempDir, type Captured } from "./harness.ts";

type Files = Record<string, string>;

const HEAD = `import { createClient } from "@supabase/supabase-js";
const db = createClient(process.env.URL, process.env.KEY);
`;
const SDK = "@supabase/supabase-js";

const { canaries } = JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as {
  canaries: { id: string; kind: string; value: string }[];
};
/** An address is personal data, not a secret. */
const SECRETS = canaries.filter(({ kind }) => kind !== "email");
/** Those the pack's key shapes and the connection-string rule know: refused wherever text is shown. */
const SHAPED = SECRETS.filter(({ kind }) =>
  ["platform-key", "jwt", "connection-string"].includes(kind),
);

const source = (text: string): Files => ({ "a.ts": `${HEAD}${text}\n` });
const quoted = (value: string): string => JSON.stringify(value);
const config = (text: string): Files => ({ "supabase/config.toml": text });

/** Where a value is never shown, whatever it looks like: it is no name of anything. */
const NEVER_A_NAME: Record<string, (v: string) => Files> = {
  literal: (v) => source(`const x = ${quoted(v)};`),
  template: (v) => source(`const y = \`\${x}${v}\`;\ndb.from(\`${v}\${x}\`).select();`),
  member: (v) => source(`db.auth[${quoted(v)}]();`),
  header: (v) =>
    source(`fetch(process.env.U + "/rest/v1/x", { headers: { apikey: ${quoted(v)} } });`),
  arguments: (v) => source(`db.from("a").select(${quoted(`${v}(*)`)}).eq(${quoted(v)}, 1);`),
  comment: (v) => source(`// ${v}\n/* ${v} */\ndb.from("a").select();`),
  directiveRule: (v) => source(`// nightwell-ignore-next-line ${v} -- ok\ndb.from("a").select();`),
  importPath: (v) =>
    source(`import x from ${quoted(`./${v}`)};\nimport y from ${quoted(v)};\nimport(x, y);`),
  environment: (v) => ({
    ".env": `SUPABASE_URL=${v}\nX="${v}"\n# ${v}\n`,
    ...source(`process.env[${quoted(v)}];`),
  }),
  lockfile: (v) => ({
    "package.json": JSON.stringify({ dependencies: { [SDK]: "2" } }),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        [`node_modules/${SDK}`]: { version: v, resolved: v, integrity: v },
        [`node_modules/${v}`]: { version: v },
      },
    }),
  }),
  tsconfig: (v) => ({
    "tsconfig.json": JSON.stringify({
      extends: `./${v}`,
      compilerOptions: { baseUrl: v, paths: { [v]: [v], "@/*": [`${v}/*`] } },
    }),
    ...source(""),
  }),
  importMap: (v) => ({
    "deno.json": JSON.stringify({ imports: { [v]: v, x: `npm:${v}` }, importMap: v }),
    ...source(""),
  }),
  configValue: (v) =>
    config(
      `project_id = ${quoted(v)}\n[api]\nschemas = [${quoted(v)}]\n` +
        `[auth.hook.send_sms]\nenabled = true\nuri = ${quoted(v)}\nsecrets = ${quoted(v)}\n`,
    ),
  broken: (v) => ({
    "package.json": `{"a": "${v}" x}`,
    "tsconfig.json": `{"${v}" }`,
    "a.ts": `const x = "${v}" ${v};\n`,
    "b.vue": `<script>\n${v} (\n`,
    "pnpm-workspace.yaml": `packages: ["${v}\n`,
    ...config(`a = ${v}\n`),
  }),
};

/** Places that are shown as a name: only a value of a key's shape is refused there. */
const NAMES: Record<string, (v: string) => Files> = {
  table: (v) => source(`db.from(${quoted(v)}).select();`),
  function: (v) => source(`db.functions.invoke(${quoted(v)});\ndb.rpc(${quoted(v)});`),
  bucket: (v) => source(`db.storage.from(${quoted(v)}).upload("a", b);`),
  channel: (v) => source(`db.channel(${quoted(v)}).on("broadcast", {}, f);`),
  objectKey: (v) => source(`const o = { ${quoted(v)}: () => db.auth.getUser() };`),
  // A name no identifier can spell is a syntax error, which is one more place.
  symbol: (v) => source(`export function ${v}() {\n  return db.from("a").select();\n}`),
  reason: (v) =>
    source(`// nightwell-ignore-next-line code.data.query -- ${v}\ndb.from("a").select();`),
  manifest: (v) => ({
    "package.json": JSON.stringify({
      name: v,
      version: v,
      scripts: { a: v },
      workspaces: [v],
      dependencies: { [SDK]: v, [v]: "1" },
    }),
    ...source(""),
  }),
  configKey: (v) =>
    config(
      `[functions.${quoted(v)}]\nverify_jwt = false\n[storage.buckets.${quoted(v)}]\n` +
        `public = true\n[auth.hook.${quoted(v)}]\nenabled = true\n`,
    ),
};

function write(files: Files): string {
  const root = tempDir();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

/** Each place with each canary, in a directory of its own, all in one project. */
function planted(places: Record<string, (v: string) => Files>, values: typeof canaries): Files {
  return Object.fromEntries(
    Object.entries(places).flatMap(([place, files]) =>
      values.flatMap(({ id, value }) =>
        Object.entries(files(value)).map(([path, text]) => [`${place}-${id}/${path}`, text]),
      ),
    ),
  );
}

/** Every way the CLI puts the report out, and two ways a run fails. */
async function outputs(root: string): Promise<{ all: string; runs: Captured[] }> {
  const file = join(tempDir(), "report.json");
  const runs: Captured[] = [];
  for (const flags of [
    ["--format", "terminal"],
    ["--format", "terminal", "--verbose"],
    ["--format", "json"],
    ["--format", "json", "--out", file],
    ["--format", "json", "--timeout", "0.001"],
    ["--config", join(root, "absent.yaml")],
  ]) {
    runs.push(await capture(["audit", ...flags], { cwd: root }));
  }
  const all = runs.map(({ out, err }) => out + err).join("") + readFileSync(file, "utf8");
  return { all, runs };
}

/** The three forms of `plan`. */
async function plans(root: string, flags: string[] = []): Promise<string> {
  let all = "";
  for (const format of ["terminal", "json", "markdown"]) {
    const run = await capture(["plan", "--format", format, ...flags], { cwd: root });
    all += run.out + run.err;
  }
  return all;
}

describe("no secret of a project's code is shown", () => {
  test("in any output, wherever it is planted", { timeout: 180_000 }, async () => {
    const root = write({ ...planted(NEVER_A_NAME, SECRETS), ...planted(NAMES, SHAPED) });
    const { all, runs } = await outputs(root);
    // The broken files are gaps, and the two last runs fail.
    expect(runs.map((run) => run.code)).toEqual([4, 4, 4, 4, 3, 2]);
    expect(all).toContain("code.data.query");
    const planned = (await plans(root)) + (await plans(root, ["--verbose"]));
    expect(planned).toContain("## Layer 1");
    for (const { id, value } of SECRETS) {
      expect(all.includes(value), id).toBe(false);
      expect(planned.includes(value), id).toBe(false);
    }
  });
});

// Windows allows no control character in a name.
describe.skipIf(process.platform === "win32")("hostile names on the terminal", () => {
  const ACTIVE =
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069]/;
  const BAD = "\u001b[2J\u001b]8;;x\u0007\u202e\nINJECTED <script>|`*";

  test("are encoded in every place", { timeout: 60_000 }, async () => {
    const root = write({
      ...planted(NAMES, [{ id: "x", kind: "", value: BAD }]),
      ...planted(NEVER_A_NAME, [{ id: "x", kind: "", value: BAD }]),
      [`${BAD}/${BAD}.ts`]: `${HEAD}db.from("a").select();\n`,
      [`supabase/functions/${BAD}/index.ts`]: "a();\n",
    });
    for (const flags of [[], ["--verbose"]]) {
      const run = await capture(["audit", "--format", "terminal", ...flags], { cwd: root });
      const text = run.out + run.err;
      expect(ACTIVE.exec(text)?.[0]).toBeUndefined();
      expect(text).not.toMatch(/^INJECTED/m);
      // The names are there, encoded.
      expect(text).toContain("\\x1b");
    }
    for (const flags of [[], ["--verbose"]]) {
      for (const format of ["terminal", "markdown"]) {
        const run = await capture(["plan", "--format", format, ...flags], { cwd: root });
        const text = run.out + run.err;
        expect(ACTIVE.exec(text)?.[0]).toBeUndefined();
        expect(text).not.toMatch(/^INJECTED/m);
        expect(text).toContain("\\x1b");
      }
    }
  });
});
