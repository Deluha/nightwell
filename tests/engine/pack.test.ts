import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { MAX_YAML_BYTES, MAX_YAML_SIZE_TEXT } from "../../src/engine/yaml.ts";
import { collectorInputs, loadInventories, loadRulePack } from "../../src/engine/pack.ts";
import { InputFormatError } from "../../src/model/errors.ts";
import { inventoryFileName } from "../../src/model/inventory.ts";

type Doc = Record<string, unknown>;

const rule = (id: string, extra: Doc = {}): Doc => ({
  id,
  title: "t",
  area: "auth",
  category: "function-call",
  severity: "needs-replacement",
  tie_kind: "open-source-service",
  status: "stable",
  since: "0.1.0",
  verified: "2026-12-02",
  component: { name: "c", licence: "l" },
  rationale: "r",
  resolution: "s",
  message: "{subject} calls {matched}",
  sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
  match: { "calls-routine": { glob: "auth.*" } },
  ...extra,
});
const ruleFile = (...rules: Doc[]): Doc => ({ schema_version: 1, family: "auth", rules });
const manifest = (extra: Doc = {}): Doc => ({
  schema_version: 1,
  pack_version: "0.1.0",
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
  changelog: [{ version: "0.1.0", added: ["db.auth.one", "db.auth.two"], retired: [] }],
  ...extra,
});

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Files are written as JSON, which is YAML; a file given as a string is written as is.
function pack(files: Record<string, Doc | string | Buffer>, manifestDoc: Doc = manifest()): URL {
  const dir = mkdtempSync(join(tmpdir(), "nightwell-pack-"));
  made.push(dir);
  const all: Record<string, Doc | string | Buffer> = { "manifest.yaml": manifestDoc, ...files };
  for (const [name, content] of Object.entries(all)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(
      join(dir, name),
      typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content),
    );
  }
  return pathToFileURL(`${dir}/`);
}

function failure(dir: URL): InputFormatError {
  try {
    loadRulePack(dir);
  } catch (error) {
    expect(error).toBeInstanceOf(InputFormatError);
    return error as InputFormatError;
  }
  throw new Error("the pack loaded");
}

const goodRules = ruleFile(rule("db.auth.two"), rule("db.auth.one"));

describe("loadRulePack", () => {
  test("the built-in pack loads with its 31 rules", () => {
    const loaded = loadRulePack();
    expect(loaded.manifest.pack_version).toBe("0.1.0");
    expect(loaded.manifest.platform.managed_schemas).toContain("auth");
    expect(loaded.rules).toHaveLength(31);
  });

  test("rules are read from each listed file and sorted by id", () => {
    const loaded = loadRulePack(pack({ "auth.yaml": goodRules }));
    expect(loaded.rules.map((r) => r.id)).toEqual(["db.auth.one", "db.auth.two"]);
    expect(loaded.manifest.files).toEqual(["auth.yaml"]);
  });

  test("a file in a subdirectory loads", () => {
    const dir = pack(
      { "families/auth.yaml": goodRules },
      manifest({ files: ["families/auth.yaml"] }),
    );
    expect(loadRulePack(dir).rules).toHaveLength(2);
  });

  test("a failure names the file, and the rule id when there is one", () => {
    const error = failure(
      pack({ "auth.yaml": ruleFile(rule("db.auth.one"), rule("db.auth.one")) }),
    );
    expect(error.file).toBe("auth.yaml");
    expect(error.message).toContain('"auth.yaml"');
    expect(error.message).toContain('"db.auth.one"');
  });

  describe("the manifest", () => {
    test("is validated against its schema", () => {
      const error = failure(pack({}, manifest({ pack_format_version: 2 })));
      expect(error.file).toBe("manifest.yaml");
      expect(error.problems.join()).toContain("pack_format_version");
    });

    test("must be YAML", () => {
      expect(failure(pack({}, "a: [" as never)).file).toBe("manifest.yaml");
    });

    test("a tooling schema must also be a managed schema", () => {
      const doc = manifest();
      const platform = doc["platform"] as Doc;
      const error = failure(
        pack(
          { "auth.yaml": goodRules },
          { ...doc, platform: { ...platform, tooling_schemas: ["x"] } },
        ),
      );
      expect(error.file).toBe("manifest.yaml");
      expect(error.message).toContain("a tooling schema must also be a managed schema");
    });

    test.each(["unknown", "2026-1-1", "None", ""])(
      "the hosted reference is none or a date, not %j",
      (value) => {
        const doc = manifest();
        const platform = doc["platform"] as Doc;
        const error = failure(
          pack(
            { "auth.yaml": goodRules },
            { ...doc, platform: { ...platform, hosted_reference: value } },
          ),
        );
        expect(error.file).toBe("manifest.yaml");
        expect(error.problems.join()).toContain("hosted_reference");
      },
    );

    test("a hosted reference may be a date", () => {
      const doc = manifest();
      const platform = doc["platform"] as Doc;
      const dir = pack(
        { "auth.yaml": goodRules },
        { ...doc, platform: { ...platform, hosted_reference: "2026-12-10" } },
      );
      expect(loadRulePack(dir).manifest.platform.hosted_reference).toBe("2026-12-10");
    });

    test("a supplied pack gets the built-in tooling schemas, not its own", () => {
      const doc = manifest();
      const platform = doc["platform"] as Doc;
      const supplied = pack(
        { "auth.yaml": goodRules },
        {
          ...doc,
          platform: {
            ...platform,
            managed_schemas: ["auth", "public"],
            tooling_schemas: ["public"],
          },
        },
      );
      const builtIn = loadRulePack().manifest.platform;
      expect(builtIn.tooling_schemas).toContain("supabase_migrations");
      // supabase_migrations is not managed by the supplied pack, so it has no effect there.
      expect(loadRulePack(supplied).manifest.platform.tooling_schemas).toEqual([]);

      const managing = pack(
        { "auth.yaml": goodRules },
        {
          ...doc,
          platform: {
            ...platform,
            managed_schemas: ["auth", "public", "supabase_migrations"],
            tooling_schemas: ["public"],
          },
        },
      );
      expect(loadRulePack(managing).manifest.platform.tooling_schemas).toEqual(
        builtIn.tooling_schemas,
      );
    });

    test("versions are three numbers", () => {
      expect(
        failure(pack({ "auth.yaml": goodRules }, manifest({ pack_version: "1" }))).message,
      ).toContain("three numbers");
    });
  });

  describe("each listed file", () => {
    test.each([
      ["a `..` path", "../outside.yaml"],
      ["an absolute path", "/etc/passwd.yaml"],
      ["a drive path", "C:/x.yaml"],
      ["a backslash path", "a\\b.yaml"],
      ["a path with an empty part", "a//b.yaml"],
      ["a path with a dot part", "./auth.yaml"],
      ["an empty path", ""],
      ["a path with a NUL", "a\0.yaml"],
      ["a file that is not .yaml", "auth.json"],
    ])("%s is refused", (_, name) => {
      const error = failure(pack({ "auth.yaml": goodRules }, manifest({ files: [name] })));
      expect(error.problems).toHaveLength(1);
    });

    test("a missing file is refused", () => {
      expect(failure(pack({}, manifest({ files: ["none.yaml"] }))).problems[0]).toContain(
        "cannot be read",
      );
    });

    test("a directory is refused", () => {
      const dir = pack({ "d.yaml/x.yaml": goodRules }, manifest({ files: ["d.yaml"] }));
      expect(failure(dir).problems[0]).toContain("regular file");
    });

    test("a file in a path that is a regular file is refused", () => {
      const dir = pack({ "auth.yaml": goodRules }, manifest({ files: ["auth.yaml/x.yaml"] }));
      expect(failure(dir).problems[0]).toContain("regular file");
    });

    test("a file over the cap is refused", () => {
      const big = `# ${"x".repeat(MAX_YAML_BYTES)}\n`;
      expect(failure(pack({ "auth.yaml": big })).problems[0]).toContain(MAX_YAML_SIZE_TEXT);
    });

    test("text that is not UTF-8 is refused", () => {
      expect(failure(pack({ "auth.yaml": Buffer.from([0xff, 0xfe, 0x41]) })).problems[0]).toContain(
        "UTF-8",
      );
    });

    test("a file that is not valid YAML is refused", () => {
      expect(failure(pack({ "auth.yaml": "a: &x 1\nb: *x\n" })).message).toContain("alias");
    });

    test("is validated against the rule-file schema", () => {
      const error = failure(pack({ "auth.yaml": ruleFile(rule("db.auth.one", { sources: [] })) }));
      expect(error.problems.join()).toContain("sources");
      const portable = rule("db.auth.one", { severity: "portable" });
      expect(
        failure(pack({ "auth.yaml": ruleFile(portable, rule("db.auth.two")) })).problems.length,
      ).toBeGreaterThan(0);
    });
  });

  describe.skipIf(process.platform === "win32")("links", () => {
    test("a symbolic link to a file is refused", () => {
      const dir = pack({ "real.yaml": goodRules }, manifest({ files: ["link.yaml"] }));
      symlinkSync(join(dir.pathname, "real.yaml"), join(dir.pathname, "link.yaml"));
      expect(failure(dir).problems[0]).toContain("symbolic link");
    });

    test("a symbolic link to a directory in the path is refused", () => {
      const outside = pack({ "auth.yaml": goodRules });
      const dir = pack({}, manifest({ files: ["linked/auth.yaml"] }));
      symlinkSync(outside.pathname, join(dir.pathname, "linked"));
      expect(failure(dir).problems[0]).toContain("symbolic link");
    });

    test("a symbolic link as the manifest is refused", () => {
      const real = pack({ "auth.yaml": goodRules });
      const dir = pack({}, manifest());
      rmSync(join(dir.pathname, "manifest.yaml"));
      symlinkSync(join(real.pathname, "manifest.yaml"), join(dir.pathname, "manifest.yaml"));
      expect(failure(dir).file).toBe("manifest.yaml");
    });
  });

  describe("the checks across rules", () => {
    test("an id defined twice, in one file or two, is refused", () => {
      const two = pack(
        { "auth.yaml": ruleFile(rule("db.auth.one")), "more.yaml": ruleFile(rule("db.auth.one")) },
        manifest({ files: ["auth.yaml", "more.yaml"] }),
      );
      expect(failure(two).problems[0]).toContain("auth.yaml");
    });

    test("an id absent from the changelog is refused", () => {
      const dir = pack(
        { "auth.yaml": goodRules },
        manifest({ changelog: [{ version: "0.1.0", added: ["db.auth.one"], retired: [] }] }),
      );
      expect(failure(dir).problems[0]).toContain("0 changelog");
    });

    test("an id added twice is refused", () => {
      const dir = pack(
        { "auth.yaml": goodRules },
        manifest({
          changelog: [
            { version: "0.1.0", added: ["db.auth.one", "db.auth.two"], retired: [] },
            { version: "0.0.9", added: ["db.auth.one"], retired: [] },
          ],
        }),
      );
      expect(failure(dir).problems[0]).toContain("2 changelog");
    });

    test("a retired id is refused", () => {
      const dir = pack(
        { "auth.yaml": goodRules },
        manifest({
          changelog: [
            {
              version: "0.1.0",
              added: ["db.auth.one", "db.auth.two"],
              retired: [{ id: "db.auth.two", replaced_by: ["db.auth.one"] }],
            },
          ],
        }),
      );
      expect(failure(dir).problems[0]).toContain("retired");
    });

    test("since must be a changelog version", () => {
      const file = ruleFile(rule("db.auth.one", { since: "0.0.5" }), rule("db.auth.two"));
      expect(failure(pack({ "auth.yaml": file })).problems[0]).toContain("not a version");
    });

    test("since must not be later than the pack version", () => {
      const changelog = [
        { version: "0.1.0", added: ["db.auth.one"], retired: [] },
        { version: "0.10.0", added: ["db.auth.two"], retired: [] },
      ];
      const file = ruleFile(rule("db.auth.one"), rule("db.auth.two", { since: "0.10.0" }));
      expect(failure(pack({ "auth.yaml": file }, manifest({ changelog }))).problems[0]).toContain(
        "later than",
      );
      const ok = pack({ "auth.yaml": file }, manifest({ changelog, pack_version: "0.10.0" }));
      expect(loadRulePack(ok).rules).toHaveLength(2);
      const major = pack({ "auth.yaml": file }, manifest({ changelog, pack_version: "0.9.99" }));
      expect(failure(major).problems[0]).toContain("later than");
      const lower = pack({ "auth.yaml": file }, manifest({ changelog, pack_version: "1.0.0" }));
      expect(loadRulePack(lower).rules).toHaveLength(2);
    });
  });

  describe("the checks within a rule", () => {
    const load = (second: Doc) =>
      failure(pack({ "auth.yaml": ruleFile(rule("db.auth.one"), second) }));
    const two = (extra: Doc) => rule("db.auth.two", extra);

    test.each(["subject-kind", "exposed-schema"])("applies_when cannot use %s", (kind) => {
      const leaf =
        kind === "subject-kind" ? { "subject-kind": ["table"] } : { "exposed-schema": true };
      const error = load(two({ applies_when: { not: leaf } }));
      expect(error.problems[0]).toContain(kind);
      expect(error.message).toContain('"db.auth.two"');
    });

    test("applies_when may use the database fact kinds", () => {
      const ok = ruleFile(
        rule("db.auth.one"),
        two({ applies_when: { extension: { exact: "x" } } }),
      );
      expect(loadRulePack(pack({ "auth.yaml": ok })).rules).toHaveLength(2);
    });

    test("a matcher nests at most 8 deep", () => {
      const nest = (levels: number): Doc => {
        let matcher: Doc = { extension: { exact: "x" } };
        for (let i = 1; i < levels; i++) matcher = { not: matcher };
        return matcher;
      };
      const ok = ruleFile(rule("db.auth.one"), two({ match: nest(8) }));
      expect(loadRulePack(pack({ "auth.yaml": ok })).rules).toHaveLength(2);
      expect(load(two({ match: nest(9) })).problems[0]).toContain("8 levels");
      expect(load(two({ applies_when: { all: [nest(9)] } })).problems[0]).toContain("8 levels");
      const wide = { all: [nest(2), { any: [nest(8)] }] };
      expect(load(two({ match: wide })).problems[0]).toContain("8 levels");
    });

    test("a privilege matcher names its roles with exact values", () => {
      const privilege = (role: Doc): Doc => ({ privilege: { role, privilege: ["select"] } });
      const ok = ruleFile(rule("db.auth.one"), two({ match: privilege({ exact: ["a", "b"] }) }));
      expect(loadRulePack(pack({ "auth.yaml": ok })).rules).toHaveLength(2);
      for (const role of [{ prefix: "a" }, { glob: "a*" }]) {
        const match = { any: [{ not: privilege(role) }] };
        expect(load(two({ match })).problems[0]).toContain("exact");
        expect(load(two({ applies_when: match })).problems[0]).toContain("exact");
      }
    });

    test("an optional confidence is one of the enumeration", () => {
      const ok = ruleFile(rule("db.auth.one"), two({ confidence: "probable" }));
      const [, loaded] = loadRulePack(pack({ "auth.yaml": ok })).rules;
      expect(loaded?.confidence).toBe("probable");
      expect(load(two({ confidence: "sure" })).problems.length).toBeGreaterThan(0);
      expect(load(two({ confidence: null })).problems.length).toBeGreaterThan(0);
    });

    test("the message uses only {subject} and {matched}", () => {
      expect(load(two({ message: "{subject} reaches {other}" })).problems[0]).toContain(
        "placeholder",
      );
      expect(load(two({ message: "{}" })).problems[0]).toContain("placeholder");
      const ok = ruleFile(rule("db.auth.one"), two({ message: "{matched} and {subject} and {" }));
      expect(loadRulePack(pack({ "auth.yaml": ok })).rules).toHaveLength(2);
    });
  });
});

describe("collectorInputs", () => {
  test("derives the kept strings, the role names and the kept setting from the pack", () => {
    const rules = ruleFile(
      rule("db.auth.one", {
        match: {
          all: [
            { "reads-setting": { exact: ["b.one", "a.one"] } },
            { "reads-setting": { prefix: "p." } },
            { not: { privilege: { role: { exact: "anon" }, privilege: ["select"] } } },
          ],
        },
        applies_when: { "reads-setting": { exact: "a.one" } },
      }),
      rule("db.auth.two", {
        match: { privilege: { role: { exact: ["anon", "authenticated"] }, privilege: ["usage"] } },
      }),
    );
    expect(collectorInputs(loadRulePack(pack({ "auth.yaml": rules })))).toEqual({
      keptStrings: { exact: ["a.one", "b.one"], prefix: ["p."] },
      roleNames: ["anon", "authenticated"],
      connection: { password_placeholders: [], platform_hosts: [], hints: [] },
      keptSettingValues: ["s.schemas"],
    });
  });
});

describe("loadInventories", () => {
  test("every verified image has an inventory file, and every file names a verified image", () => {
    const images = loadRulePack().manifest.verified_against.images;
    const loaded = loadInventories();
    expect(loaded.map(({ inventory }) => inventory.image).sort()).toEqual([...images].sort());
    for (const { file, inventory } of loaded) {
      expect(file).toBe(`inventory/${inventoryFileName(inventory.image)}`);
    }
  });

  test("an inventory that does not match the schema is refused with its file named", () => {
    const dir = pack({ "inventory/x.json": '{"image": 1}' });
    expect(() => loadInventories(dir)).toThrow(InputFormatError);
    expect(() => loadInventories(dir)).toThrow(/inventory\/x\.json/);
  });

  test("a supplied pack directory's own inventory folder does not change the inventories", () => {
    const builtIn = loadRulePack().inventories;
    expect(builtIn?.length).toBeGreaterThan(0);
    const dir = pack({
      "auth.yaml": ruleFile(rule("db.auth.one"), rule("db.auth.two")),
      "inventory/x.json": '{"image": 1}',
    });
    expect(loadRulePack(dir).inventories).toEqual(builtIn);
  });

  test("a pack without an inventory folder has none", () => {
    expect(loadInventories(pack({}))).toEqual([]);
  });

  test("an inventory folder that cannot be listed is an error, not an empty list", () => {
    const load = () => loadInventories(pack({ inventory: "not a folder" }));
    expect(load).toThrow(InputFormatError);
    expect(load).toThrow(/cannot be listed/);
  });
});
