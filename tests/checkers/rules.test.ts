import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import {
  checkRules,
  loadedWordPatterns,
  primaryVariant,
  type LoadedWords,
  type RulesInput,
} from "../../scripts/checkers/rules.ts";
import { loadCodeFindings, loadVariants } from "../../scripts/lib/variants.ts";
import { MANIFEST_OBJECT, subjectMatchesObject } from "../../scripts/lib/fixture-subjects.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { SUBJECT_KINDS } from "../../src/model/enumerations.ts";
import type { Finding, Subject } from "../../src/model/finding.ts";
import { MANIFEST_PATH, manifestEntries } from "../fixture/manifest.ts";
import { PRIMARY_MAJOR } from "../snapshots/paths.ts";

const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const only = <T>(item: T | undefined): T => {
  if (item === undefined) throw new Error("the test input lacks an item");
  return item;
};
const TODAY = "2026-12-24";

let base: RulesInput;
beforeAll(async () => {
  const pack = loadRulePack();
  base = {
    pack,
    files: Object.fromEntries(pack.rules.map((rule) => [rule.id, "packs/database/x.yaml"])),
    loaded: json("scripts/data/loaded-words.json") as LoadedWords,
    variants: loadVariants(pack),
    code: [await loadCodeFindings(pack), await loadCodeFindings(pack)],
    entries: manifestEntries(),
    manifestFile: MANIFEST_PATH,
    packManifest: {
      file: "packs/manifest.yaml",
      text: readFileSync("packs/manifest.yaml", "utf8"),
    },
    codePack: { file: "packs/code.yaml", text: readFileSync("packs/code.yaml", "utf8") },
    today: TODAY,
  };
});

/** The messages of a run over a copy of the committed input, changed by `edit`. */
function run(edit: (input: RulesInput) => void): string[] {
  const copy = structuredClone(base);
  edit(copy);
  return checkRules(copy).map((problem) => problem.message);
}
const entry = (input: RulesInput, id: string) => {
  const found = input.entries.find((candidate) => candidate["id"] === id);
  if (found === undefined) throw new Error(`no entry ${id}`);
  return found;
};

describe("the committed pack, snapshot and manifest", () => {
  test("pass every check", () => {
    expect(checkRules(base)).toEqual([]);
  });
  test("the lists are not empty", () => {
    expect(base.loaded.words.length).toBeGreaterThan(20);
  });
});

describe("rule ids", () => {
  test("a duplicated id is a problem naming the rule and its file", () => {
    const problems = checkRules({
      ...base,
      pack: {
        ...base.pack,
        rules: [...base.pack.rules, structuredClone(only(base.pack.rules[0]))],
      },
    });
    expect(problems.some((p) => p.message.includes("defined twice") && p.file !== undefined)).toBe(
      true,
    );
  });
});

describe("sources (R3)", () => {
  const first = (input: RulesInput) => only(only(input.pack.rules[0]).sources[0]);
  test("a host that is not accepted", () => {
    expect(run((i) => (first(i).url = "https://example.com/docs/a"))).toEqual([
      expect.stringContaining("not on an accepted host and path"),
    ]);
  });
  test("a scheme other than https", () => {
    expect(run((i) => (first(i).url = "http://supabase.com/docs/a")).length).toBe(1);
  });
  test("a date in the future, before the floor, or malformed", () => {
    expect(run((i) => (first(i).read = "2026-12-25"))).toEqual([
      expect.stringContaining("in the future"),
    ]);
    expect(run((i) => (first(i).read = "2026-11-24"))).toEqual([
      expect.stringContaining("is before 2026-11-25"),
    ]);
    expect(run((i) => (first(i).read = "2026-02-30"))).toEqual([
      expect.stringContaining("is not YYYY-MM-DD"),
    ]);
  });
  test("a rule with no source", () => {
    expect(run((i) => (only(i.pack.rules[0]).sources = []))).toEqual([
      expect.stringContaining("cites no source"),
    ]);
  });
});

describe("the pack manifest's URLs (R3)", () => {
  const refused = (url: string) =>
    `pack manifest: source '${url}' is not on an accepted host and path (R3)`;
  test("an unpinned URL in a comment", () => {
    const url = "https://github.com/supabase/splinter";
    expect(run((i) => (i.packManifest.text += `# ${url}\n`))).toEqual([refused(url)]);
  });
  test("an http URL", () => {
    const url = "http://supabase.com/docs/a";
    expect(run((i) => (i.packManifest.text += `# ${url}\n`))).toEqual([refused(url)]);
  });
  test.each([".", ",", ";", ":", ".,"])("a trailing '%s' is not part of the URL", (suffix) => {
    const url = "https://supabase.com/x";
    expect(run((i) => (i.packManifest.text += `# Source: ${url}${suffix}\n`))).toEqual([
      refused(url),
    ]);
  });
});

describe("the code pack's URLs (R3)", () => {
  test("a source on a host that is not accepted is reported against its file", () => {
    const url = "https://example.com/docs/a";
    const problems = checkRules({
      ...base,
      codePack: { ...base.codePack, text: `${base.codePack.text}# Source: ${url}, read x\n` },
    });
    expect(problems.map(({ file, message }) => [file, message])).toEqual([
      ["packs/code.yaml", `code pack: source '${url}' is not on an accepted host and path (R3)`],
    ]);
  });
});

describe("self-hosted overrides (R3, R11)", () => {
  const override = (input: RulesInput) => {
    const found = input.pack.rules.find((rule) => rule.self_hosted !== undefined)?.self_hosted;
    return only(found);
  };
  test("a source on a host that is not accepted, a future date, or no source", () => {
    expect(run((i) => (only(override(i).sources[0]).url = "https://example.com/a"))).toEqual([
      expect.stringMatching(/self_hosted: source 'https:\/\/example.com\/a' is not on an accepted/),
    ]);
    expect(run((i) => (only(override(i).sources[0]).read = "2026-12-25"))).toEqual([
      expect.stringContaining("self_hosted: source read date 2026-12-25 is in the future"),
    ]);
    expect(run((i) => (override(i).sources = []))).toEqual([
      expect.stringContaining("self_hosted: cites no source"),
    ]);
  });
  test("a loaded word in the message, the rationale or the resolution", () => {
    for (const field of ["message", "rationale", "resolution"] as const) {
      expect(run((i) => (override(i)[field] = "A risky choice."))).toEqual([
        expect.stringContaining(`self_hosted: the ${field} uses the loaded word 'risky'`),
      ]);
    }
  });
});

describe("loaded words (R11)", () => {
  test("each text field of a rule is checked", () => {
    for (const field of ["title", "rationale", "resolution", "message"] as const) {
      expect(run((i) => (only(i.pack.rules[0])[field] = "A risky choice."))).toEqual([
        expect.stringContaining(`the ${field} uses the loaded word 'risky'`),
      ]);
    }
  });
  test("matching is case-insensitive and on whole words", () => {
    const patterns = loadedWordPatterns(["lock-in", "vendor lock", "bad"]);
    const hits = (text: string) => [...patterns].filter(([, p]) => p.test(text)).map(([w]) => w);
    expect(hits("It is BAD.")).toEqual(["bad"]);
    expect(hits("a vendor   lock here")).toEqual(["vendor lock"]);
    expect(hits("a lock-in")).toEqual(["lock-in"]);
    expect(hits("a badge, a bad_name, a lock-ins")).toEqual([]);
  });
});

describe("the primary snapshot (R4)", () => {
  test("a rule that fires on no finding", () => {
    expect(
      run((i) => {
        i.pack.rules.push({ ...structuredClone(only(i.pack.rules[0])), id: "db.test.never-fires" });
        primaryVariant(i).findings = primaryVariant(i).findings.filter(
          (f) => f.rule_id !== "db.test.never-fires",
        );
      }),
    ).toEqual([expect.stringContaining("db.test.never-fires fires on no finding")]);
  });

  test("a rule that fires only away from every manifest entry", () => {
    const messages = run((i) => {
      const rule = { ...structuredClone(only(i.pack.rules[0])), id: "db.test.off-manifest" };
      i.pack.rules.push(rule);
      primaryVariant(i).findings.push({
        ...structuredClone(only(primaryVariant(i).findings[0])),
        id: "ffffffffffffffff",
        rule_id: rule.id,
        subject: { kind: "table", schema: "nowhere", name: "none", signature: null, parent: null },
      });
    });
    expect(messages).toEqual([
      expect.stringContaining("db.test.off-manifest fires on no manifest"),
    ]);
  });

  test("two findings with one id", () => {
    const messages = run((i) => {
      primaryVariant(i).findings.push({
        ...structuredClone(only(primaryVariant(i).findings[0])),
        rule_id: "db.test.other",
      });
    });
    expect(messages).toEqual(expect.arrayContaining([expect.stringContaining("share the id")]));
  });
});

describe("the snapshot variants", () => {
  const PG15 = "db.pg15-only-pgjwt-plv8";
  test("an entry with postgres_major is held to the variant's findings", () => {
    expect(entry(base, PG15)["postgres_major"]).toBe(15);
    expect(run((i) => (entry(i, PG15)["expected_rules"] as string[]).splice(0, 1))).toEqual([
      expect.stringMatching(
        new RegExp(`^entry ${PG15}: finding of rule db\\.\\S+ is not in expected_rules$`),
      ),
    ]);
  });
  test("the same entry without postgres_major finds nothing on the primary snapshot", () => {
    const messages = run((i) => delete entry(i, PG15)["postgres_major"]);
    expect(messages).toEqual([
      `entry ${PG15}: expected rule db.ext.schema-qualified-call has no finding on the entry's objects`,
      `entry ${PG15}: expected rule db.ext.third-party has no finding on the entry's objects`,
      `entry ${PG15}: expected rule db.rest.exposed-routine has no finding on the entry's objects`,
    ]);
  });
  test("a postgres_major with no variant is a problem", () => {
    expect(run((i) => (entry(i, PG15)["postgres_major"] = 14))).toEqual([
      `entry ${PG15}: postgres_major 14 has no snapshot variant`,
    ]);
  });
  test("a postgres_major that is not an integer is a problem", () => {
    for (const value of ["15", 15.5]) {
      expect(run((i) => (entry(i, PG15)["postgres_major"] = value))).toEqual([
        `entry ${PG15}: postgres_major is not an integer`,
      ]);
    }
  });
  test("finding ids are unique in each variant", () => {
    const messages = run((i) => {
      const variant = only(i.variants.find((v) => v.major !== PRIMARY_MAJOR));
      variant.findings.push({
        ...structuredClone(only(variant.findings[0])),
        rule_id: "db.test.other",
      });
    });
    expect(messages).toEqual([
      expect.stringMatching(/share the id \w+ in tests\/snapshots\/fixture-pg15\.json/),
    ]);
  });
});

describe("the manifest entries", () => {
  const ruleOf = (input: RulesInput, id: string): string[] => {
    const rules = entry(input, id)["expected_rules"] as string[];
    return rules;
  };
  test("a finding the entry does not list", () => {
    const messages = run((i) => ruleOf(i, "db.cellars-auth-uid-default").splice(0, 1));
    expect(messages).toEqual([
      expect.stringMatching(
        /^entry db\.cellars-auth-uid-default: finding of rule db\.auth\.helper-call is not in expected_rules$/,
      ),
    ]);
  });
  test("a listed rule with no finding", () => {
    const messages = run((i) => ruleOf(i, "db.members-auth-users-fk").push("db.auth.helper-call"));
    expect(messages).toEqual([expect.stringContaining("has no finding on the entry's objects")]);
  });
  test("a pending entry may list a rule that has no finding yet", () => {
    const messages = run((i) => {
      const e = entry(i, "db.members-auth-users-fk");
      e["pending"] = true;
      ruleOf(i, "db.members-auth-users-fk").push("db.auth.helper-call");
    });
    expect(messages).toEqual([]);
  });
  test("a pending entry still may not have a finding it does not list", () => {
    const messages = run((i) => {
      entry(i, "db.members-auth-users-fk")["pending"] = true;
      ruleOf(i, "db.members-auth-users-fk").splice(0, 1);
    });
    expect(messages).toEqual([expect.stringContaining("not in expected_rules")]);
  });
  test("a rule that does not exist", () => {
    const messages = run((i) => {
      const e = entry(i, "db.members-auth-users-fk");
      e["pending"] = true;
      ruleOf(i, "db.members-auth-users-fk").push("db.nope.nope");
    });
    expect(messages).toEqual([expect.stringContaining("'db.nope.nope', which is not a rule")]);
  });
  test("a non-pending tie that lists no rule", () => {
    const messages = run((i) => {
      const e = entry(i, "db.members-auth-users-fk");
      e["expected_rules"] = [];
      primaryVariant(i).findings = primaryVariant(i).findings.filter(
        (f) => f.subject.name !== "members_user_id_fkey",
      );
    });
    expect(messages).toEqual([expect.stringContaining("a tie lists no rule")]);
  });
  test("a control with a tie that is not REST exposure", () => {
    const messages = run((i) => {
      const control = entry(i, "db.bottles-quantity-check");
      const finding = structuredClone(
        only(
          primaryVariant(i).findings.find(
            (f) => f.severity !== "portable" && f.category !== "api-exposure",
          ),
        ),
      );
      finding.id = "eeeeeeeeeeeeeeee";
      finding.subject = {
        kind: "constraint",
        schema: "public",
        name: "bottles_quantity_check",
        signature: null,
        parent: "public.bottles",
      };
      primaryVariant(i).findings.push(finding);
      control["expected_rules"] = [finding.rule_id];
    });
    expect(messages).toEqual([expect.stringMatching(/a control has a tie from rule db\./)]);
  });
  test("a control's REST-exposure tie must be listed, even when pending", () => {
    const messages = run((i) => {
      const control = entry(i, "db.foreign-server-postgres-fdw");
      control["pending"] = true;
      control["expected_rules"] = ["db.fdw.server"];
    });
    expect(messages).toEqual([expect.stringContaining("db.rest.exposed-relation is not in")]);
  });
  test("an entry that names no database object and no file", () => {
    expect(run((i) => i.entries.push({ id: "code.x", kind: "tie", location: {} }))).toContainEqual(
      expect.stringContaining("names no database object and no file"),
    );
  });
});

describe("the fixture's code", () => {
  const code = (i: RulesInput) => i.code[0];
  const both = (i: RulesInput, edit: (run: RulesInput["code"][0]) => void) => {
    i.code.forEach(edit);
  };

  test("a removed rule is a finding the entry's expectation lacks", () => {
    const messages = run((i) => {
      i.pack.rules = i.pack.rules.filter((rule) => rule.id !== "code.rpc.call");
      both(i, (scan) => {
        scan.findings = scan.findings.filter((finding) => finding.rule_id !== "code.rpc.call");
      });
    });
    expect(messages).toContainEqual(
      "entry code.rpc-search-bottles: expected rule code.rpc.call has no finding on the entry's objects",
    );
  });
  test("a finding the entry does not list", () => {
    const messages = run((i) => (entry(i, "code.query-single")["expected_rules"] = []));
    expect(messages).toContainEqual(
      "entry code.query-single: finding of rule code.data.query is not in expected_rules",
    );
  });
  test("a tie on a control", () => {
    const messages = run((i) => (entry(i, "code.query-single")["kind"] = "control"));
    expect(messages).toContainEqual(
      "entry code.query-single: a control has a tie from rule code.data.query",
    );
  });
  test("a control's portable finding is its file's, and has to be there", () => {
    const messages = run((i) => {
      both(i, (scan) => {
        scan.findings = scan.findings.filter((one) => one.rule_id !== "code.portable.driver");
      });
    });
    expect(messages).toContainEqual(
      "entry code.control-pg-driver: expected rule code.portable.driver has no finding on the entry's objects",
    );
  });
  test("an entry with a call takes only the portable finding of that call", () => {
    const messages = run((i) => {
      both(i, (scan) => {
        scan.findings = scan.findings.filter((one) => one.evidence.matched !== "kysely");
      });
    });
    expect(messages).toContainEqual(
      "entry code.control-kysely-builder: expected rule code.portable.driver has no finding on the entry's objects",
    );
  });
  test.each([
    ["on the control's symbol", "pool"],
    ["at module level in the control's file", null],
  ])("a tie %s still fails", (_, symbol) => {
    const messages = run((i) => {
      both(i, (scan) => {
        const query = scan.findings.find((one) => one.rule_id === "code.data.query");
        if (query === undefined) throw new Error("no query finding");
        const location = { ...query.location, file: "app/worker/src/reports.ts", symbol };
        scan.findings.push({ ...query, location });
      });
    });
    expect(messages).toContainEqual(
      expect.stringMatching(/code\.data\.query .* belongs to no entry/),
    );
  });
  test("a tie that belongs to no entry, and one that belongs to two", () => {
    const without = run((i) => {
      i.entries = i.entries.filter((e) => e["id"] !== "code.query-single");
    });
    expect(without).toContainEqual(
      expect.stringMatching(/code\.data\.query .* belongs to no entry/),
    );
    const twice = run((i) =>
      i.entries.push({ ...entry(i, "code.query-single"), id: "code.again" }),
    );
    expect(twice).toContainEqual(expect.stringContaining("belongs to more than one entry"));
  });
  test("an expected gap the scan does not report", () => {
    const messages = run((i) => {
      both(i, (scan) => (scan.gaps = []));
    });
    expect(messages).toContainEqual(
      "entry code.manifest-flutter: the scan reports no gap that matches expected_gap",
    );
  });
  const flutter = "fixture/app/mobile/pubspec.yaml";
  const expected = (file: string) => ({
    query: "code-other-sdks",
    status: "unsupported-language",
    file,
  });
  test("an expected gap of another file than the entry's", () => {
    const messages = run(
      (i) => (entry(i, "code.query-single")["expected_gap"] = expected(flutter)),
    );
    expect(messages).toContainEqual(
      "entry code.query-single: expected_gap does not name the entry's file",
    );
  });
  test("an expected gap that names only a part of the gap's path", () => {
    const messages = run((i) => {
      const e = entry(i, "code.manifest-flutter");
      const part = "fixture/pubspec.yaml";
      e["location"] = { file: part };
      e["expected_gap"] = expected(part);
    });
    expect(messages).toContainEqual(
      "entry code.manifest-flutter: the scan reports no gap that matches expected_gap",
    );
  });
  test("an expected gap on a file with a code finding", () => {
    const messages = run((i) => {
      const e = entry(i, "code.query-single");
      const { file } = e["location"] as { file: string };
      e["expected_gap"] = expected(file);
      both(i, (scan) => {
        const detail = `not read: ${file.slice("fixture/".length)}`;
        scan.gaps.push({ ...only(scan.gaps[0]), detail });
      });
    });
    expect(messages).toEqual([
      "entry code.query-single: expected_gap names a file that has a code finding",
    ]);
  });
  test("two scans that differ, and two findings with one id", () => {
    expect(run((i) => code(i).findings.pop())).toContainEqual(
      "two scans of the fixture's code differ",
    );
    const messages = run((i) => {
      both(i, (scan) => scan.findings.push(structuredClone(only(scan.findings[0]))));
    });
    expect(messages).toContainEqual(expect.stringContaining("share the id"));
  });
});

describe("the mapping of location objects to subjects", () => {
  const subject = (over: Partial<Subject>): Subject => ({
    kind: "table",
    schema: "public",
    name: "t",
    signature: null,
    parent: null,
    ...over,
  });
  test("each kind of object", () => {
    const cases: [Record<string, unknown>, Partial<Subject>, boolean][] = [
      [{ object: "table", schema: "public", name: "t" }, {}, true],
      [{ object: "table", schema: "other", name: "t" }, {}, false],
      [{ object: "view", schema: "public", name: "t" }, {}, false],
      [{ object: "index", schema: "public", name: "t" }, {}, false],
      [
        { object: "column", schema: "public", table: "b", name: "c" },
        { kind: "column", name: "c", parent: "public.b" },
        true,
      ],
      [
        { object: "function", schema: "public", name: "f", args: "a int" },
        { kind: "function", name: "f", signature: "a int" },
        true,
      ],
      [
        { object: "function", schema: "public", name: "f", args: "" },
        { kind: "function", name: "f", signature: "a int" },
        false,
      ],
      [
        {
          object: "grant",
          on: "table",
          schema: "public",
          name: "t",
          role: "anon",
          privilege: "select",
        },
        { kind: "grant", parent: "table:anon:SELECT" },
        true,
      ],
      [
        {
          object: "grant",
          on: "function",
          schema: "public",
          name: "f",
          args: "a int",
          role: "anon",
          privilege: "execute",
        },
        { kind: "grant", name: "f", signature: "a int", parent: "function:anon:EXECUTE" },
        true,
      ],
      [
        {
          object: "default-privilege",
          schema: "public",
          name: "tables",
          role: "anon",
          privilege: "select",
        },
        { kind: "default-privilege", name: "table", parent: "postgres:anon:SELECT" },
        true,
      ],
      [
        { object: "extension", name: "x", schema: "s" },
        { kind: "extension", name: "x", schema: "e" },
        true,
      ],
      [
        { object: "publication-table", name: "p", schema: "public", table: "t" },
        { kind: "publication-table", parent: "p" },
        true,
      ],
      [
        { object: "role-setting", role: "r", setting: "s.t" },
        { kind: "role-setting", schema: null, name: "r", parent: "s.t" },
        true,
      ],
    ];
    for (const [object, over, expected] of cases) {
      expect(subjectMatchesObject(subject(over), object), JSON.stringify(object)).toBe(expected);
    }
  });
  test("a grant is held to its schema, except a schema grant, whose name is the schema", () => {
    const grant = {
      object: "grant",
      on: "table",
      schema: "other",
      name: "t",
      role: "anon",
      privilege: "select",
    };
    const stands = (over: Partial<Subject>) =>
      subject({ kind: "grant", parent: "table:anon:SELECT", ...over });
    expect(subjectMatchesObject(stands({}), grant)).toBe(false);
    expect(subjectMatchesObject(stands({ schema: "other" }), grant)).toBe(true);
    const onSchema = { ...grant, on: "schema", name: "s" };
    expect(
      subjectMatchesObject(
        stands({ schema: null, name: "s", parent: "schema:anon:SELECT" }),
        onSchema,
      ),
    ).toBe(true);
  });

  test("every subject kind is placed: it stands for a manifest object kind or for none", () => {
    expect(Object.keys(MANIFEST_OBJECT).sort()).toEqual([...SUBJECT_KINDS].sort());
    const standing = Object.values(MANIFEST_OBJECT).filter((kind) => kind !== null);
    expect(new Set(standing).size).toBe(standing.length);
  });

  test("a finding on a kind the mapping leaves out is a problem naming the rule and the kind", () => {
    expect(MANIFEST_OBJECT["index"]).toBeNull();
    const messages = run((i) => {
      primaryVariant(i).findings.push({
        ...structuredClone(only(primaryVariant(i).findings[0])),
        id: "dddddddddddddddd",
        subject: { kind: "index", schema: "public", name: "i", signature: null, parent: null },
      });
    });
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/rule db\.\S+ has a finding on a subject of kind index/),
      ]),
    );
  });

  test("the committed manifest maps onto findings", () => {
    const on = (id: string): Finding[] =>
      primaryVariant(base).findings.filter((f) =>
        (entry(base, id)["location"] as { database: Record<string, unknown>[] }).database.some(
          (object) => subjectMatchesObject(f.subject, object),
        ),
      );
    expect(on("db.members-auth-users-fk").map((f) => f.rule_id)).toEqual([
      "db.auth.users-foreign-key",
    ]);
    expect(on("db.bottles-quantity-check")).toEqual([]);
  });
});

describe("findings of the project configuration", () => {
  const ENTRY = "code.config-fn-restock";
  const RULE = "config.functions.settings";
  test("an entry without its finding is a problem", () => {
    const messages = run((input) => {
      for (const scan of input.code) {
        scan.findings = scan.findings.filter(
          (finding) => !(finding.rule_id === RULE && finding.subject.name === "functions.restock"),
        );
      }
    });
    expect(messages).toContain(
      `entry ${ENTRY}: expected rule ${RULE} has no finding on the entry's objects`,
    );
  });
  test("a finding without its entry is a problem", () => {
    const messages = run((input) => {
      input.entries = input.entries.filter((candidate) => candidate["id"] !== ENTRY);
    });
    expect(messages).toEqual([
      expect.stringMatching(/config\.functions\.settings .* belongs to no entry/),
    ]);
  });
});

describe("what a code entry reaches", () => {
  const PROBLEM = "the findings on the entry do not reach what reaches names";
  const has = (messages: string[], text: string) => messages.some((m) => m.includes(text));

  test("another object than the findings carry is a problem", () => {
    const messages = run((input) => {
      entry(input, "code.fn-restock-update")["reaches"] = {
        object: "table",
        schema: "public",
        name: "cellars",
      };
    });
    expect(has(messages, PROBLEM)).toBe(true);
  });
  test("an object where the findings carry none is a problem", () => {
    const messages = run((input) => {
      for (const { findings } of input.code) {
        for (const finding of findings) delete finding.reaches;
      }
    });
    expect(has(messages, PROBLEM)).toBe(true);
  });
  test("one finding that carries another object beside the named one is a problem", () => {
    const messages = run((input) => {
      for (const { findings } of input.code) {
        for (const finding of [...findings]) {
          if (!finding.reaches) continue;
          const reaches = { ...finding.reaches, name: "casks" };
          findings.push({ ...structuredClone(finding), reaches });
        }
      }
    });
    expect(has(messages, PROBLEM)).toBe(true);
  });
  test("a reaches that is no mapping is a problem of its own", () => {
    const messages = run((input) => {
      entry(input, "code.fn-restock-update")["reaches"] = "bottles";
    });
    expect(has(messages, "reaches is not a mapping")).toBe(true);
    expect(has(messages, "reaches is on no code entry")).toBe(false);
  });
  test("reaches on an entry of no code is a problem", () => {
    const messages = run((input) => {
      const other = input.entries.find((one) => !String(one["id"]).startsWith("code."));
      only(other)["reaches"] = { object: "bucket", name: "labels" };
    });
    expect(has(messages, "reaches is on no code entry")).toBe(true);
  });
  test("a finding that carries an object on an entry without reaches is a problem", () => {
    const messages = run((input) => {
      delete entry(input, "code.fn-restock-update")["reaches"];
    });
    expect(has(messages, "reaches is missing")).toBe(true);
  });
});
