import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { pathToFileURL } from "node:url";
import { loadRulePack as loadBase, packDigest } from "../../src/engine/pack.ts";
import { InputFormatError } from "../../src/model/errors.ts";
import { analyze, loadRulePack } from "../../src/index.ts";
import { MAX_EXTERNAL_FILES } from "../../src/model/rule.ts";
import { completeSnapshot } from "../cli/harness.ts";

type Doc = Record<string, unknown>;
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const rule = (id: string, extra: Doc = {}): Doc => ({
  id,
  title: "Team rule",
  area: "auth",
  category: "function-call",
  severity: "needs-replacement",
  tie_kind: "open-source-service",
  status: "stable",
  since: "1.0.0",
  verified: "2026-12-02",
  component: { name: "c", licence: "l" },
  rationale: "r",
  resolution: "s",
  message: "{subject} calls {matched}",
  sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
  match: { "calls-routine": { glob: "auth.*" } },
  ...extra,
});
const manifest = (extra: Doc = {}): Doc => ({
  schema_version: 1,
  name: "team-rules",
  pack_version: "1.0.0",
  pack_format_version: 1,
  files: ["team.yaml"],
  ...extra,
});
const ruleFile = (...rules: Doc[]): Doc => ({ schema_version: 1, family: "auth", rules });

// JSON is YAML; the files are written as JSON.
function external(files: Record<string, Doc | string>, manifestDoc: Doc = manifest()): string {
  const dir = mkdtempSync(join(tmpdir(), "nightwell-ext-"));
  made.push(dir);
  for (const [name, content] of Object.entries({ "manifest.yaml": manifestDoc, ...files })) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}
const fails = (dir: string, text: string): void => {
  expect(() => loadRulePack({ external: dir })).toThrow(InputFormatError);
  expect(() => loadRulePack({ external: dir })).toThrow(text);
};

describe("the pack digest", () => {
  test("is stable and names the algorithm", () => {
    const first = loadRulePack().digest;
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(loadRulePack().digest).toBe(first);
  });

  test("changes with any part's bytes and cannot be forged by moving a boundary", () => {
    const a = packDigest([
      { path: "a", bytes: Buffer.from("xy") },
      { path: "b", bytes: Buffer.from("z") },
    ]);
    const moved = packDigest([
      { path: "a", bytes: Buffer.from("x") },
      { path: "b", bytes: Buffer.from("yz") },
    ]);
    const edited = packDigest([
      { path: "a", bytes: Buffer.from("xy") },
      { path: "b", bytes: Buffer.from("w") },
    ]);
    expect(new Set([a, moved, edited]).size).toBe(3);
  });

  test("an external pack's digest changes when a rule file changes", () => {
    const one = loadRulePack({
      external: external({ "team.yaml": ruleFile(rule("db.team.one")) }),
    });
    const two = loadRulePack({
      external: external({ "team.yaml": ruleFile(rule("db.team.one", { title: "Other" })) }),
    });
    expect(one.external[0]?.digest).not.toBe(two.external[0]?.digest);
    expect(one.digest).toBe(loadRulePack().digest);
  });
});

describe("an external pack", () => {
  test("loads, merges with the built-in rules and is named in the report", () => {
    const pack = loadRulePack({
      external: external({ "team.yaml": ruleFile(rule("db.team.one")) }),
    });
    expect(pack.external).toMatchObject([{ name: "team-rules", version: "1.0.0" }]);
    expect(pack.rules.map((r) => r.id)).toContain("db.team.one");
    const report = analyze(completeSnapshot(), pack);
    expect(report.pack.external).toEqual([
      { name: "team-rules", version: "1.0.0", digest: pack.external[0]?.digest },
    ]);
    expect(analyze(completeSnapshot(), loadRulePack()).pack.external).toEqual([]);
  });

  test("a rule id that is built-in is refused", () => {
    const builtIn = loadRulePack().rules[0]?.id ?? "";
    fails(external({ "team.yaml": ruleFile(rule(builtIn)) }), "built-in");
  });

  test("a rule id retired in the built-in changelog is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "nightwell-base-"));
    made.push(dir);
    const base = {
      schema_version: 1,
      pack_version: "1.0.0",
      pack_format_version: 1,
      verified_against: { cli: "3.4.0", images: [], sdk: [] },
      platform: {
        connection: { password_placeholders: [], platform_hosts: [], hints: [] },
        managed_schemas: ["auth"],
        tooling_schemas: [],
        signature: { schemas: [], roles: [] },
        exposed_schemas_default: ["public"],
        exposed_schemas_setting: "s.schemas",
        hosted_reference: "none",
      },
      files: ["auth.yaml"],
      changelog: [
        {
          version: "1.0.0",
          added: ["db.auth.base"],
          retired: [{ id: "db.auth.gone", replaced_by: [] }],
        },
      ],
    };
    writeFileSync(join(dir, "manifest.yaml"), JSON.stringify(base));
    writeFileSync(join(dir, "auth.yaml"), JSON.stringify(ruleFile(rule("db.auth.base"))));
    const retired = external({ "team.yaml": ruleFile(rule("db.auth.gone")) });
    expect(() => loadBase(pathToFileURL(`${dir}/`), retired)).toThrow("retired");
    const fine = external({ "team.yaml": ruleFile(rule("db.team.one")) });
    expect(loadBase(pathToFileURL(`${dir}/`), fine).rules).toHaveLength(2);
  });

  test("a duplicated id is refused", () => {
    fails(
      external({ "team.yaml": ruleFile(rule("db.team.one"), rule("db.team.one")) }),
      "also defined",
    );
  });

  test("a bad manifest is refused", () => {
    fails(
      external({ "team.yaml": ruleFile(rule("db.team.one")) }, manifest({ name: "Bad Name" })),
      "manifest.yaml",
    );
    fails(external({}, manifest({ pack_format_version: 2 })), "manifest.yaml");
    fails(external({ "team.yaml": ruleFile() }, manifest({ name: "built-in" })), "built-in");
  });

  describe.skipIf(process.platform === "win32")("links", () => {
    function linkTo(target: string): string {
      const holder = mkdtempSync(join(tmpdir(), "nightwell-ext-"));
      made.push(holder);
      const link = join(holder, "link");
      symlinkSync(target, link);
      return link;
    }

    test("a symbolic link as a rule file is not followed", () => {
      const dir = external({ "real.yaml": ruleFile(rule("db.team.one")) });
      symlinkSync(join(dir, "real.yaml"), join(dir, "team.yaml"));
      fails(dir, "symbolic link");
    });

    test("a symbolic link as the pack directory is refused", () => {
      const target = external({ "team.yaml": ruleFile(rule("db.team.one")) });
      fails(linkTo(target), "symbolic link");
    });

    test("a link in a parent directory is followed", () => {
      const target = external({ "team.yaml": ruleFile(rule("db.team.one")) });
      const link = linkTo(join(target, ".."));
      const pack = loadRulePack({ external: join(link, basename(target)) });
      expect(pack.external).toMatchObject([{ name: "team-rules" }]);
    });

    test("a link the pack never reads is not looked at", () => {
      const dir = external({ "team.yaml": ruleFile(rule("db.team.one")) });
      symlinkSync(join(dir, "team.yaml"), join(dir, "unlisted.yaml"));
      symlinkSync(tmpdir(), join(dir, "elsewhere"));
      expect(loadRulePack({ external: dir }).external).toMatchObject([{ name: "team-rules" }]);
    });
  });

  test("more than the allowed number of files is refused", () => {
    const names = Array.from({ length: MAX_EXTERNAL_FILES + 1 }, (_, i) => `f${i}.yaml`);
    fails(external({}, manifest({ files: names })), String(MAX_EXTERNAL_FILES));
  });

  test("a missing directory is refused", () => {
    expect(() => loadRulePack({ external: join(tmpdir(), "nightwell-no-such-dir") })).toThrow(
      InputFormatError,
    );
  });
});
