import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import { parseReport, type AuditReport } from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { capture, completeSnapshot, tempDir, type Captured } from "./harness.ts";

const NOW = () => new Date("2026-12-11T12:00:00Z");
const json = (result: Captured): Record<string, unknown> =>
  JSON.parse(result.out) as Record<string, unknown>;

const teamRule = {
  id: "db.team.one",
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
};

function tree(files: Record<string, string>): string {
  const root = tempDir();
  const all = {
    "snap.json": canonicalJson(completeSnapshot()),
    "pack/manifest.yaml": JSON.stringify({
      schema_version: 1,
      name: "team-rules",
      pack_version: "1.0.0",
      pack_format_version: 1,
      files: ["team.yaml"],
    }),
    "pack/team.yaml": JSON.stringify({ schema_version: 1, family: "auth", rules: [teamRule] }),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const audit = (root: string, extra: string[] = []): Promise<Captured> =>
  capture(["audit", "--snapshot", join(root, "snap.json"), "--format", "json", ...extra], {
    cwd: root,
    now: NOW,
  });
const reportOf = (result: Captured): AuditReport => parseReport(result.out);

describe("rules list", () => {
  test("terminal: one encoded table row per rule, with its pack", async () => {
    const result = await capture(["rules", "list"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.out).toContain("db.vault.secret");
    expect(result.out).toContain("built-in");
  });

  test("terminal: an external pack's control sequences are encoded in list and explain (R10)", async () => {
    const hostile = (word: string) => `${word} \u001b[31m \u009b2J \u001b]8;;https://x.test\u0007`;
    const root = tree({
      "pack/team.yaml": JSON.stringify({
        schema_version: 1,
        family: "auth",
        rules: [
          {
            ...teamRule,
            title: hostile("title"),
            component: { name: hostile("component"), licence: "l" },
            rationale: hostile("rationale"),
            message: hostile("message"),
            sources: [
              {
                url: "https://supabase.com/docs/x?\u001b[31m\u009b2J\u001b]8;;h\u0007",
                read: "2026-12-02",
              },
            ],
          },
        ],
      }),
    });
    for (const argv of [
      ["rules", "list"],
      ["rules", "explain", "db.team.one"],
    ]) {
      const result = await capture([...argv, "--rules", join(root, "pack")], { cwd: root });
      expect(result.code, result.err).toBe(EXIT_OK);
      expect(result.out).toContain("db.team.one");
      expect(result.out).not.toContain("\u001b");
      expect(result.out).not.toContain("\u009b");
      expect(result.out).not.toContain("\u0007");
    }
    const explained = await capture(
      ["rules", "explain", "db.team.one", "--rules", join(root, "pack")],
      {
        cwd: root,
      },
    );
    expect(explained.out).toContain("rationale");
  });

  test("json: a versioned list; --rules adds the external pack's rules", async () => {
    const plain = json(await capture(["rules", "list", "--format", "json"]));
    expect(plain["schema_version"]).toBe(1);
    const root = tree({});
    const withPack = json(
      await capture(["rules", "list", "--format", "json", "--rules", join(root, "pack")]),
    ) as { rules: { id: string; pack: string }[] };
    expect(withPack.rules.find((r) => r.id === "db.team.one")?.pack).toBe("team-rules");
    expect((plain["rules"] as unknown[]).length + 1).toBe(withPack.rules.length);
  });
});

describe("rules explain", () => {
  test("shows the self_hosted override", async () => {
    const terminal = await capture(["rules", "explain", "db.vault.secret"]);
    expect(terminal.code).toBe(EXIT_OK);
    expect(terminal.out).toContain("postgres-extension");
    const result = json(await capture(["rules", "explain", "db.vault.secret", "--format", "json"]));
    expect(result).toMatchObject({
      schema_version: 1,
      rule: { id: "db.vault.secret", self_hosted: { tie_kind: "postgres-extension" } },
    });
  });

  test("an unknown id is a usage error with a hint", async () => {
    const result = await capture(["rules", "explain", "db.no.such"]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("nightwell rules list");
    expect(result.out).toBe("");
  });

  test("a missing id or action is a usage error", async () => {
    expect((await capture(["rules", "explain"])).code).toBe(EXIT_USAGE);
    expect((await capture(["rules"])).code).toBe(EXIT_USAGE);
  });
});

describe("reads", () => {
  test("lists exactly the allow-list's relations, functions and settings", async () => {
    const allow = JSON.parse(readFileSync("queries/allow-list.json", "utf8")) as {
      relations: Record<string, string[]>;
      functions: { name: string }[];
      settings: string[];
    };
    const result = json(await capture(["reads", "--format", "json"])) as {
      schema_version: number;
      relations: { relation: string; columns: string[] }[];
      functions: { name: string }[];
      settings: string[];
    };
    expect(result.schema_version).toBe(1);
    expect(result.relations.map((r) => r.relation)).toEqual(Object.keys(allow.relations).sort());
    for (const entry of result.relations) {
      expect(entry.columns).toEqual([...(allow.relations[entry.relation] ?? [])].sort());
    }
    expect(result.functions).toHaveLength(allow.functions.length);
    expect(result.settings).toEqual([...allow.settings].sort());
    const terminal = (await capture(["reads", "--format", "terminal"])).out;
    expect(terminal).toContain(Object.keys(allow.relations)[0]);
    expect(terminal).toMatch(/pg_user_mappings.*\(deny-list exception: only these columns\)/);
  });
});

describe("audit --rules", () => {
  test("the report names the external pack, and its rules carry the pack", async () => {
    const root = tree({});
    const report = reportOf(await audit(root, ["--rules", join(root, "pack")]));
    expect(report.pack.external).toMatchObject([{ name: "team-rules", version: "1.0.0" }]);
    expect(report.pack.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const terminal = await capture(
      [
        "audit",
        "--snapshot",
        join(root, "snap.json"),
        "--format",
        "terminal",
        "--rules",
        join(root, "pack"),
      ],
      { cwd: root, now: NOW },
    );
    expect(terminal.out).toContain("External pack: team-rules 1.0.0 sha256:");
  });

  test("a rules_off entry may name an external rule only when the pack is loaded", async () => {
    const config = JSON.stringify({
      schema_version: 1,
      rules_off: [{ rule: "db.team.one", reason: "not used here" }],
    });
    const root = tree({ "nightwell.config.json": config });
    expect((await audit(root, ["--rules", join(root, "pack")])).code).toBe(EXIT_OK);
    expect((await audit(root)).code).toBe(EXIT_USAGE);
  });

  test("a bad pack directory is a configuration error", async () => {
    const root = tree({});
    const result = await audit(root, ["--rules", join(root, "missing")]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toMatch(/^nightwell: /);
  });
});

describe("the exposed-schemas source", () => {
  const settings = JSON.stringify({ schema_version: 1, exposed_schemas: ["web"] });

  test("from the file alone it is config", async () => {
    const root = tree({ "nightwell.config.json": settings });
    expect(reportOf(await audit(root)).exposed_schemas).toMatchObject({
      source: "config",
      values: ["web"],
    });
  });

  test("a flag wins over the file", async () => {
    const root = tree({ "nightwell.config.json": settings });
    expect(reportOf(await audit(root, ["--exposed-schemas", "app"])).exposed_schemas).toMatchObject(
      { source: "flag", values: ["app"] },
    );
  });
});
