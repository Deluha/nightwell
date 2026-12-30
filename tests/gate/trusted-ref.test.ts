import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { urlFor } from "../proofs/live.ts";
import { EXIT_GATE, EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import type { CheckDocument } from "../../src/model/baseline.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { MAX_CONFIG_BYTES } from "../../src/model/config.ts";
import { validateDocument } from "../../src/model/validate.ts";
import { openRepository, trackedFiles, type Repository } from "../../src/cli/trusted-ref.ts";
import { DeadlineError } from "../../src/model/errors.ts";
import { toolVersion } from "../../src/tool-version.ts";
import { capture, completeSnapshot, fakeCollector, tempDir } from "../cli/harness.ts";

const BASELINE = "nightwell.baseline.json";
const CONFIG = "nightwell.config.json";
const PATH = process.env["PATH"] ?? "";
const HOME = tempDir();
// On Windows a link needs a privilege, and a script cannot stand in for git.exe.
const WINDOWS = process.platform === "win32";

function realGit(): string {
  const name = WINDOWS ? "git.exe" : "git";
  for (const entry of PATH.split(delimiter).filter((one) => isAbsolute(one))) {
    const file = join(entry, name);
    if (!existsSync(file) || !statSync(file).isFile()) continue;
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not a program: the next directory may hold one.
    }
  }
  throw new Error(`No ${name} is in the directories of PATH.`);
}
const REAL_GIT = realGit();

// The stand-in author comes from the environment; no configuration of git is read or written.
const GIT_ENV = {
  PATH,
  HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Stand In",
  GIT_AUTHOR_EMAIL: "stand-in@example.invalid",
  GIT_COMMITTER_NAME: "Stand In",
  GIT_COMMITTER_EMAIL: "stand-in@example.invalid",
};
const git = (dir: string, ...args: string[]): string =>
  execFileSync(REAL_GIT, args, { cwd: dir, env: GIT_ENV, encoding: "utf8", stdio: "pipe" });

// Built from parts, so that no line of this file reads as a call of the client.
const PACKAGE = ["@supabase", "supabase-js"].join("/");
const call = (table: string): string => `import { createClient } from "${PACKAGE}";
const client = createClient("http://localhost", "k");
export const read = () => client.from("${table}").select("id");
`;

function write(dir: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}

const json = (dir: string, path: string, value: unknown): void => {
  write(dir, path, JSON.stringify(value));
};

const config = (dir: string, fields: object, path = CONFIG): void => {
  json(dir, path, { schema_version: 1, ...fields });
};

const commit = (dir: string): void => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "c");
};

const run = (cwd: string, args: string[], env: Record<string, string> = { PATH, HOME }) =>
  capture(["check", ...args], { cwd, env });

async function checked(cwd: string, ...args: string[]) {
  const result = await run(cwd, [...args, "--format", "json"]);
  expect(result.err + result.out).not.toBe("");
  const document = JSON.parse(result.out) as CheckDocument;
  expect(validateDocument("check", document)).toEqual([]);
  return { ...result, document };
}

const TRUSTED = ["--trusted-ref", "base"];

/** A repository whose tag `base` holds one call of the client and the baseline recorded from it. */
async function repository(
  prepare: (dir: string) => void = () => {},
  target: string[] = [],
): Promise<string> {
  const dir = tempDir();
  git(dir, "init", "-q");
  write(dir, join(...target, "web", "a.ts"), call("first"));
  prepare(dir);
  const made = await run(dir, [...target, "--update-baseline"]);
  expect(made.err).not.toContain("error");
  expect(made.code).toBe(EXIT_OK);
  commit(dir);
  git(dir, "tag", "base");
  return dir;
}

const everyRule = (dir: string) => {
  const recorded = JSON.parse(readFileSync(join(dir, BASELINE), "utf8")) as {
    findings: { rule_id: string }[];
  };
  return [...new Set(recorded.findings.map((one) => one.rule_id))];
};

/** The head passes against its own files and fails against the ref's. */
async function bypass(
  dir: string,
  expected: { failing: string; changes?: string[]; control?: boolean },
  target: string[] = [],
) {
  commit(dir);
  if (expected.control !== false) {
    const control = await run(dir, target);
    expect(control.err + control.out).toBeDefined();
    expect(control.code, control.err).toBe(EXIT_OK);
  }
  const result = await checked(dir, ...target, ...TRUSTED);
  expect(result.code).toBe(EXIT_GATE);
  expect(result.document.failing).toContain(expected.failing);
  for (const change of expected.changes ?? []) {
    expect(result.document.gate_changed.map((one) => one.change)).toContain(change);
  }
  return result.document;
}

describe("a head cannot loosen its own gate", { timeout: 120_000 }, () => {
  test("nothing changed passes, and says which commit it was judged by", async () => {
    const dir = await repository();
    const { code, document } = await checked(dir, ...TRUSTED);
    expect(code).toBe(EXIT_OK);
    expect(document.trusted_commit).toBe(git(dir, "rev-parse", "base").trim());
    expect(document.gate_changed).toEqual([]);
    expect(document.skipped_listed).toEqual({ baseline: true, current: true });
  });

  test("a new suppression of the configuration", async () => {
    const dir = await repository();
    write(dir, "web/b.ts", call("second"));
    const added = await checked(dir);
    config(dir, {
      suppressions: added.document.new.map((one) => ({ id: one.id, reason: "r" })),
    });
    const document = await bypass(dir, {
      failing: "gate-changed",
      changes: ["config-added", "suppression-added"],
    });
    expect(document.failing).toContain("new");
  });

  test("a rule switched off", async () => {
    const dir = await repository();
    write(dir, "web/b.ts", call("second"));
    config(dir, { rules_off: everyRule(dir).map((rule) => ({ rule, reason: "r" })) });
    const document = await bypass(dir, { failing: "new", changes: ["rule-off-added"] });
    expect(document.failing).toContain("gate-changed");
  });

  test("a wider ignore", async () => {
    const dir = await repository();
    write(dir, "extra/b.ts", call("second"));
    config(dir, { ignore: ["extra/"] });
    const document = await bypass(dir, { failing: "new", changes: ["ignore-changed"] });
    expect(document.failing).toContain("gate-changed");
  });

  test("a wider .gitignore over a tracked file", async () => {
    const dir = await repository();
    write(dir, "web/b.ts", call("second"));
    git(dir, "add", "web/b.ts");
    write(dir, ".gitignore", "web/b.ts\n");
    const document = await bypass(dir, { failing: "newly-skipped" });
    expect(document.newly_skipped).toEqual([{ path: "web/b.ts", reason: "gitignore" }]);
  });

  test("a threshold raised", async () => {
    const dir = await repository();
    write(dir, "web/b.ts", call("second"));
    config(dir, { gate: { fail_on: "needs-redesign" } });
    const document = await bypass(dir, { failing: "new", changes: ["threshold-changed"] });
    expect(document.fail_on).toBe("needs-replacement");
  });

  test("a narrowed list of exposed schemas", async () => {
    const dir = await repository((at) => {
      config(at, { exposed_schemas: ["public", "api"] });
    });
    config(dir, { exposed_schemas: ["public"] });
    await bypass(dir, { failing: "gate-changed", changes: ["exposed-schemas-changed"] });
  });

  test("an entry added to the baseline", async () => {
    const dir = await repository();
    write(dir, "web/b.ts", call("second"));
    expect((await run(dir, ["--update-baseline"])).code).toBe(EXIT_OK);
    const document = await bypass(dir, { failing: "new", changes: ["baseline-changed"] });
    expect(document.failing).toContain("gate-changed");
  });

  test("a baseline removed or made unreadable", async () => {
    const dir = await repository();
    rmSync(join(dir, BASELINE));
    await bypass(dir, {
      failing: "gate-changed",
      changes: ["baseline-removed"],
      control: false,
    });
    write(dir, BASELINE, "{");
    await bypass(dir, {
      failing: "gate-changed",
      changes: ["baseline-unreadable"],
      control: false,
    });
  });

  test("a configuration file planted in a nearer directory", async () => {
    const dir = await repository(
      (at) => {
        config(at, {});
      },
      ["app"],
    );
    config(dir, {}, `app/${CONFIG}`);
    await bypass(dir, { failing: "gate-changed", changes: ["config-moved"] }, ["app"]);
  });

  test("a deleted configuration, and one that no longer loads", async () => {
    const dir = await repository((at) => {
      config(at, { ignore: ["docs/"] });
    });
    rmSync(join(dir, CONFIG));
    await bypass(dir, { failing: "gate-changed", changes: ["config-removed", "ignore-changed"] });
    write(dir, CONFIG, "{");
    await bypass(dir, {
      failing: "gate-changed",
      changes: ["config-unreadable"],
      control: false,
    });
  });

  // One more query in the file that has the client, under a directive.
  const ignored = `${call("first")}// nightwell-ignore-next-line code.data.query -- reviewed
export const more = () => client.from("second").select("id");
`;

  test("a new inline suppression", async () => {
    const dir = await repository();
    write(dir, "web/a.ts", ignored);
    const document = await bypass(dir, {
      failing: "gate-changed",
      changes: ["inline-suppression-added"],
    });
    expect(document.failing).toEqual(["gate-changed"]);
    expect(document.suppressed.length).toBeGreaterThan(0);
  });

  test("an inline suppression the baseline records stays accepted", async () => {
    const dir = await repository((at) => {
      write(at, "web/a.ts", ignored);
    });
    const { code, document } = await checked(dir, ...TRUSTED);
    expect(code).toBe(EXIT_OK);
    expect(document.gate_changed).toEqual([]);
  });

  const shared = `import { createClient } from "${PACKAGE}";
export const db = createClient("http://localhost", "k");
`;
  const user = (from: string): string =>
    `import { db } from "${from}";\nexport const read = () => db.from("second").select("id");\n`;
  const paths = { compilerOptions: { paths: { "@/*": ["./web/*"] } } };

  test("known limit: a stale baseline count hides as many new gaps", async () => {
    const hidden = `${"../".repeat(200)}shared`;
    const dir = await repository((at) => {
      write(at, "web/shared.ts", shared);
    });
    write(dir, "web/old.ts", user(hidden));
    expect((await run(dir, ["--update-baseline", "--allow-gaps"])).code).toBe(EXIT_OK);
    rmSync(join(dir, "web/old.ts"));
    commit(dir);
    git(dir, "tag", "-f", "base");
    write(dir, "web/b.ts", user(hidden));
    commit(dir);
    const { code, document } = await checked(dir, ...TRUSTED, "--allow-gaps");
    expect(code).toBe(EXIT_OK);
    expect(document.gate_changed).toEqual([]);
  });

  test.each([
    {
      name: "an import path too long to follow",
      plain: "./shared",
      hide: (): string => `${"../".repeat(200)}shared`,
      gap: "code code-tracking limit-exceeded",
    },
    {
      name: "a tsconfig that extends a file outside the directory",
      plain: "@/shared",
      hide: (dir: string): string => {
        json(dir, "tsconfig.json", { extends: "../outside.json" });
        return "@/shared";
      },
      gap: "code code-tracking partial",
    },
  ])("a tie behind $name, with --allow-gaps", async ({ plain, hide, gap }) => {
    const dir = await repository((at) => {
      write(at, "web/shared.ts", shared);
      json(at, "tsconfig.json", paths);
    });
    // Followed, the tie is found.
    write(dir, "web/b.ts", user(plain));
    expect((await run(dir, ["--allow-gaps"])).code).toBe(EXIT_GATE);
    write(dir, "web/b.ts", user(hide(dir)));
    commit(dir);
    expect((await run(dir, ["--allow-gaps"])).code).toBe(EXIT_OK);
    const document = await bypass(dir, { failing: "gate-changed", control: false }, [
      "--allow-gaps",
    ]);
    expect(document.new).toEqual([]);
    expect(document.gate_changed).toEqual([{ change: "coverage-gap-added", detail: gap }]);
  });

  test("a file made unparseable, with --allow-gaps", async () => {
    const dir = await repository();
    write(dir, "web/a.ts", Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0xff, 0xfe]));
    commit(dir);
    expect((await run(dir, ["--allow-gaps"])).code).toBe(EXIT_OK);
    const document = await bypass(dir, { failing: "newly-skipped", control: false }, [
      "--allow-gaps",
    ]);
    expect(document.newly_skipped).toEqual([{ path: "web/a.ts", reason: "parse-failed" }]);
  });

  test("a file grown over the size cap", async () => {
    const dir = await repository();
    write(dir, "web/a.ts", `${call("first")}//${" ".repeat(2 * 1024 * 1024)}\n`);
    commit(dir);
    expect((await run(dir, ["--allow-gaps"])).code).toBe(EXIT_OK);
    const document = await bypass(dir, { failing: "newly-skipped", control: false }, [
      "--allow-gaps",
    ]);
    expect(document.newly_skipped).toEqual([{ path: "web/a.ts", reason: "too-large" }]);
  });

  test.skipIf(WINDOWS)("a source file, and a directory, replaced by a link", async () => {
    const dir = await repository((at) => {
      write(at, "lib/c.ts", "export const x = 1;\n");
    });
    write(dir, "notes.txt", "nothing\n");
    rmSync(join(dir, "web", "a.ts"));
    symlinkSync("../notes.txt", join(dir, "web", "a.ts"));
    renameSync(join(dir, "lib"), join(dir, ".hidden-lib"));
    symlinkSync(".hidden-lib", join(dir, "lib"));
    commit(dir);
    expect((await run(dir, ["--allow-gaps"])).code).toBe(EXIT_OK);
    const document = await bypass(dir, { failing: "newly-skipped", control: false }, [
      "--allow-gaps",
    ]);
    expect(document.newly_skipped).toEqual(
      expect.arrayContaining([
        { path: "lib", reason: "link" },
        { path: "web/a.ts", reason: "link" },
      ]),
    );
  });

  test("a tool version bumped only in the head", async () => {
    const depends = (version: string) => ({ devDependencies: { nightwell: version } });
    const older = (at: string): void => {
      // As an earlier pack would have recorded it: another digest, and no entry for the call.
      const recorded = JSON.parse(readFileSync(join(at, BASELINE), "utf8")) as {
        pack: { rules: { digest: string }[] };
        findings: unknown[];
      };
      for (const rule of recorded.pack.rules) rule.digest = `sha256:${"1".repeat(64)}`;
      recorded.findings = [];
      json(at, BASELINE, recorded);
    };
    for (const [trusted, code] of [
      ["0.0.1", EXIT_GATE],
      [`^${toolVersion()}`, EXIT_GATE],
      [toolVersion(), EXIT_OK],
    ] as const) {
      const dir = await repository((at) => {
        json(at, "package.json", depends(trusted));
      });
      older(dir);
      commit(dir);
      git(dir, "tag", "-f", "base");
      json(dir, "package.json", depends(toolVersion()));
      commit(dir);
      expect((await run(dir, [])).code).toBe(EXIT_OK);
      const result = await checked(dir, ...TRUSTED);
      expect(result.code).toBe(code);
      expect(result.document.pack_changed.length).toBeGreaterThan(0);
      expect(result.document.failing).toEqual(code === EXIT_OK ? [] : ["pack-changed"]);
      const text = await run(dir, TRUSTED);
      if (code === EXIT_GATE) expect(text.out).toContain("on the trusted branch");
    }
  });

  test("the summary names the differences, encoded", async () => {
    const dir = await repository();
    // Windows has no control character in a file name.
    write(dir, WINDOWS ? "web/[2J.ts" : "web/\u001b[2J.ts", call("second"));
    write(dir, ".gitignore", "*.ts\n!a.ts\n");
    config(dir, { ignore: ["x/"] });
    git(dir, "add", "-A", "-f");
    git(dir, "commit", "-q", "-m", "c");
    const text = await run(dir, TRUSTED);
    expect(text.code).toBe(EXIT_GATE);
    expect(text.out).toContain("Configuration and baseline are those of the commit ");
    expect(text.out).toContain("config-added");
    expect(text.out).toContain("Newly skipped files");
    expect(text.out).toContain("2J.ts");
    expect(text.out).not.toContain("\u001b");
  });
});

// A pack of one rule over the query the repository's file makes; JSON is YAML.
function teamPack(dir: string, fields: object = {}): void {
  json(dir, "manifest.yaml", {
    schema_version: 1,
    name: "team-rules",
    pack_version: "1.0.0",
    pack_format_version: 1,
    files: ["team.yaml"],
  });
  const rule = {
    id: "code.team.query",
    title: "Team rule",
    area: "database",
    category: "sdk-call",
    severity: "needs-replacement",
    tie_kind: "open-source-service",
    status: "stable",
    since: "1.0.0",
    verified: "2026-12-02",
    component: { name: "c", licence: "l" },
    rationale: "r",
    resolution: "s",
    message: "{subject} calls {matched}.",
    sources: [{ url: "https://supabase.com/docs/x", read: "2026-12-02" }],
    match: { "sdk-call": "from.select" },
    ...fields,
  };
  json(dir, "team.yaml", { schema_version: 1, family: "database", rules: [rule] });
}

/** As an earlier pack of the rule would have recorded it: another digest, and no finding. */
function recordedEarlier(dir: string): void {
  const recorded = JSON.parse(readFileSync(join(dir, BASELINE), "utf8")) as {
    pack: { rules: { id: string; digest: string }[] };
    findings: { rule_id: string }[];
  };
  for (const rule of recorded.pack.rules) {
    if (rule.id === "code.team.query") rule.digest = `sha256:${"1".repeat(64)}`;
  }
  recorded.findings = recorded.findings.filter((one) => one.rule_id !== "code.team.query");
  json(dir, BASELINE, recorded);
}

describe("an external pack of the repository", { timeout: 120_000 }, () => {
  const RULES = ["--rules", "pack"];
  const withPack = async (format: "sha1" | "sha256" = "sha1"): Promise<string> => {
    const dir = tempDir();
    git(dir, "init", "-q", `--object-format=${format}`);
    write(dir, "web/a.ts", call("first"));
    teamPack(join(dir, "pack"));
    const made = await run(dir, [...RULES, "--update-baseline"]);
    expect(made.code, made.err).toBe(EXIT_OK);
    commit(dir);
    git(dir, "tag", "base");
    return dir;
  };
  const changed = async (dir: string) => {
    const { code, document } = await checked(dir, ...RULES, ...TRUSTED);
    expect(code).toBe(EXIT_GATE);
    expect(document.gate_changed).toContainEqual({ change: "rules-changed", detail: "pack" });
    expect(document.failing).toContain("gate-changed");
    return document;
  };

  test.each(["sha1", "sha256"] as const)("unchanged passes (%s)", async (format) => {
    const dir = await withPack(format);
    for (const rules of ["pack", join(dir, "pack")]) {
      const { code, document } = await checked(dir, "--rules", rules, ...TRUSTED);
      expect(code).toBe(EXIT_OK);
      expect(document.gate_changed).toEqual([]);
    }
  });

  test("weakened fails, and passes without the flag", async () => {
    const dir = await withPack();
    teamPack(join(dir, "pack"), { match: { "sdk-call": "from.delete" } });
    commit(dir);
    expect((await run(dir, RULES)).code).toBe(EXIT_OK);
    await changed(dir);
  });

  test("a file added to it fails", async () => {
    const dir = await withPack();
    write(dir, "pack/more/extra.txt", "x");
    await changed(dir);
  });

  test.skipIf(WINDOWS)("a file removed and a link in it fail", async () => {
    const dir = await withPack();
    renameSync(join(dir, "pack", "team.yaml"), join(dir, "team.yaml"));
    symlinkSync("../team.yaml", join(dir, "pack", "team.yaml"));
    const result = await run(dir, [...RULES, ...TRUSTED]);
    // The loader itself refuses a linked rule file.
    expect(result.code).toBe(EXIT_USAGE);
    rmSync(join(dir, "pack", "team.yaml"));
    renameSync(join(dir, "team.yaml"), join(dir, "pack", "team.yaml"));
    symlinkSync("../web/a.ts", join(dir, "pack", "extra"));
    await changed(dir);
  });

  test("a directory with too many files counts as changed", async () => {
    const dir = await withPack();
    for (let i = 0; i < 1_000; i++) write(dir, `pack/x/${i}`, "");
    commit(dir);
    git(dir, "tag", "-f", "base");
    await changed(dir);
  });

  test("a pack the ref does not have", async () => {
    const dir = await withPack();
    teamPack(join(dir, "other"));
    const absent = await checked(dir, "--rules", "other", ...TRUSTED);
    expect(absent.document.gate_changed).toContainEqual({
      change: "rules-changed",
      detail: "other",
    });
  });

  test.skipIf(WINDOWS)("a pack reached through a link", async () => {
    const dir = await withPack();
    symlinkSync("pack", join(dir, "linked"));
    const linked = await run(dir, ["--rules", "linked", ...TRUSTED]);
    expect(linked.code).toBe(EXIT_USAGE);
    expect(linked.err).toContain("goes through a symbolic link");
  });

  test("its changed findings are held only where the pack is the ref's", async () => {
    const dir = await withPack();
    recordedEarlier(dir);
    commit(dir);
    git(dir, "tag", "-f", "base");
    const held = await checked(dir, ...RULES, ...TRUSTED);
    expect(held.document.pack_changed.map((one) => one.rule_id)).toContain("code.team.query");
    expect(held.code).toBe(EXIT_OK);
    const outside = join(tempDir(), "pack");
    teamPack(outside);
    const unheld = await checked(dir, "--rules", outside, ...TRUSTED);
    expect(unheld.document.failing).toEqual(["pack-changed"]);
    teamPack(join(dir, "pack"), { title: "Other" });
    const edited = await checked(dir, ...RULES, ...TRUSTED);
    expect(edited.document.failing).toEqual(["pack-changed", "gate-changed"]);
  });
});

/** A repository `app` with its own tag `base`, inside a repository that holds `web/a.ts` there too. */
describe("a repository inside another", { timeout: 120_000 }, () => {
  const inner = async (dir: string): Promise<string> => {
    const app = join(dir, "app");
    git(app, "init", "-q");
    expect((await run(app, ["--update-baseline"])).code).toBe(EXIT_OK);
    commit(app);
    git(app, "tag", "base");
    return app;
  };

  test("a directory the head turned into a submodule is refused", async () => {
    const dir = await repository(() => {}, ["app"]);
    git(dir, "rm", "-r", "-q", "--cached", "app");
    const app = await inner(dir);
    const id = git(app, "rev-parse", "HEAD").trim();
    git(dir, "update-index", "--add", "--cacheinfo", `160000,${id},app`);
    for (const [cwd, args] of [
      [dir, ["app"]],
      [app, []],
    ] as const) {
      const result = await run(cwd, [...args, ...TRUSTED]);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain("submodule of an outer one");
      expect((await run(cwd, [...args])).code).toBe(EXIT_OK);
    }
  });

  test("a clone the outer repository does not track is read", async () => {
    const dir = await repository();
    write(dir, "app/web/a.ts", call("first"));
    await inner(dir);
    const { code } = await checked(dir, "app", ...TRUSTED);
    expect(code).toBe(EXIT_OK);
  });

  test("an outer repository that cannot be asked is refused", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".git"));
    write(dir, "app/web/a.ts", call("first"));
    const app = await inner(dir);
    const result = await run(app, TRUSTED);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("cannot be asked");
  });
});

describe("exposed schemas from the head's own files", { timeout: 120_000 }, () => {
  const project = (dir: string, schemas: string[]): void => {
    write(dir, "supabase/config.toml", `[api]\nschemas = ${JSON.stringify(schemas)}\n`);
  };

  test("narrowed, they fail against a database report", async () => {
    const snapshot = join(tempDir(), "snapshot.json");
    writeFileSync(snapshot, canonicalJson(completeSnapshot()));
    const flags = ["--snapshot", snapshot];
    const dir = tempDir();
    git(dir, "init", "-q");
    project(dir, ["public", "api"]);
    expect((await run(dir, [...flags, "--update-baseline"])).code).toBe(EXIT_OK);
    commit(dir);
    git(dir, "tag", "base");
    expect((await run(dir, [...flags, ...TRUSTED])).code).toBe(EXIT_OK);
    project(dir, ["public"]);
    commit(dir);
    expect((await run(dir, flags)).code).toBe(EXIT_OK);
    const { code, document } = await checked(dir, ...flags, ...TRUSTED);
    expect(code).toBe(EXIT_GATE);
    expect(document.gate_changed).toEqual([{ change: "exposed-schemas-changed", detail: null }]);
  });
});

/** A `git` on PATH that records what it was given, then runs the real one. */
interface Call {
  env: Record<string, string>;
  argv: string[];
}

function recording(): { env: Record<string, string>; seen: () => Call[] } {
  const bin = tempDir();
  const log = join(bin, "log");
  write(
    bin,
    "git",
    `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ env: process.env, argv: process.argv.slice(2) }) + "\\n");
const run = spawnSync(${JSON.stringify(REAL_GIT)}, process.argv.slice(2), { stdio: "inherit" });
process.exit(run.status ?? 1);
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  return {
    env: { PATH: `${bin}${delimiter}${PATH}`, HOME },
    seen: () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Call),
  };
}

describe("a hostile repository and git", { timeout: 120_000 }, () => {
  test.skipIf(WINDOWS)("git gets a fixed environment and nothing else", async () => {
    const dir = await repository();
    const stub = recording();
    const result = await capture(["check", ...TRUSTED], {
      cwd: dir,
      api: fakeCollector().api,
      env: {
        ...stub.env,
        NIGHTWELL_DATABASE_URL: "postgresql://stand-in@stand-in/db",
        GIT_DIR: "/nowhere",
        OTHER: "x",
      },
    });
    expect(result.code, result.err).toBe(EXIT_OK);
    const seen = stub.seen();
    expect(seen.length).toBeGreaterThan(2);
    for (const { env, argv } of seen) {
      expect(argv.slice(0, 2)).toEqual(["-c", "core.fsmonitor=false"]);
      // macOS itself adds this one to every process.
      const given = Object.keys(env).filter(
        (key) => !(process.platform === "darwin" && key === "__CF_USER_TEXT_ENCODING"),
      );
      expect(given.sort()).toEqual([
        "GIT_ALLOW_PROTOCOL",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_LITERAL_PATHSPECS",
        "GIT_NO_LAZY_FETCH",
        "GIT_NO_REPLACE_OBJECTS",
        "GIT_OPTIONAL_LOCKS",
        "GIT_TERMINAL_PROMPT",
        "HOME",
        "PATH",
      ]);
    }
  });

  test("a git planted in the project is never run", async () => {
    const dir = await repository();
    const ran = join(tempDir(), "ran");
    // On Windows the planted files are no program, so running one would fail the check.
    const name = WINDOWS ? "git.exe" : "git";
    const planted = WINDOWS ? "no program\n" : `#!/bin/sh\ntouch '${ran}'\nexit 1\n`;
    write(dir, name, planted);
    chmodSync(join(dir, name), 0o755);
    write(dir, `tools/${name}`, planted);
    chmodSync(join(dir, "tools", name), 0o755);
    const linked = tempDir();
    if (!WINDOWS) symlinkSync(join(dir, name), join(linked, name));
    commit(dir);
    const hostile = [dir, join(dir, "tools"), ".", "", "tools", linked, PATH].join(delimiter);
    const result = await run(dir, TRUSTED, { PATH: hostile, HOME });
    expect(result.code).toBe(EXIT_OK);
    expect(() => readFileSync(ran)).toThrow();
    const none = await run(dir, TRUSTED, { PATH: join(dir, "tools"), HOME });
    expect(none.code).toBe(EXIT_USAGE);
    expect(none.err).toContain("No git executable is found");
  });

  test("a bare layout in the project is not discovered", async () => {
    const dir = await repository(
      (at) => {
        git(at, "init", "-q", "--bare", "app");
      },
      ["app"],
    );
    const { code, document } = await checked(dir, "app", ...TRUSTED);
    expect(code).toBe(EXIT_OK);
    expect(document.trusted_commit).toBe(git(dir, "rev-parse", "base").trim());
  });

  test("a ref that could be a flag or holds a control character is refused", async () => {
    const dir = await repository();
    for (const ref of ["--output=x", "-zz", "base\nmain", "x".repeat(1001)]) {
      const result = await run(dir, [`--trusted-ref=${ref}`]);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain("takes the name of a commit");
      expect(result.err).not.toContain(ref);
    }
    for (const ref of ["", "absent", "base:web/a.ts"]) {
      const result = await run(dir, [`--trusted-ref=${ref}`]);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).not.toContain("fatal");
    }
  });

  test("a tag object is taken as its commit, and a replacement ref is not followed", async () => {
    const dir = await repository();
    const trusted = git(dir, "rev-parse", "base").trim();
    git(dir, "tag", "-a", "-m", "t", "annotated", "base");
    write(dir, "web/b.ts", call("second"));
    expect((await run(dir, ["--update-baseline"])).code).toBe(EXIT_OK);
    commit(dir);
    git(dir, "replace", trusted, "HEAD");
    const { code, document } = await checked(dir, "--trusted-ref", "annotated");
    expect(document.trusted_commit).toBe(trusted);
    expect(code).toBe(EXIT_GATE);
    expect(document.failing).toContain("new");
  });

  test("a linked worktree is read", async () => {
    const dir = await repository();
    const tree = join(tempDir(), "tree");
    git(dir, "worktree", "add", "-q", "--detach", tree, "base");
    const { code, document } = await checked(tree, ...TRUSTED);
    expect(code).toBe(EXIT_OK);
    expect(document.skipped_listed.current).toBe(true);
  });

  test("a shallow clone without the ref is told to fetch it", async () => {
    const dir = await repository();
    commit(dir);
    const clone = join(tempDir(), "clone");
    git(dir, "clone", "-q", "--depth=1", "--no-tags", pathToFileURL(realpathSync(dir)).href, clone);
    const result = await run(clone, TRUSTED);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("The clone is shallow");
  });

  test("no repository is refused", async () => {
    const outside = tempDir();
    write(outside, "web/a.ts", call("first"));
    const none = await run(outside, TRUSTED);
    expect(none.code).toBe(EXIT_USAGE);
    expect(none.err).toContain("in a git repository");
  });

  test.skipIf(WINDOWS)("a directory reached through a link is refused", async () => {
    const dir = await repository(() => {}, ["app"]);
    renameSync(join(dir, "app"), join(dir, "moved"));
    symlinkSync("moved", join(dir, "app"));
    const linked = await run(dir, ["app", ...TRUSTED]);
    expect(linked.code).toBe(EXIT_USAGE);
    expect(linked.err).toContain("goes through a symbolic link");
  });

  test("what the ref must hold, and where the flags may point", async () => {
    const password = `pw${randomBytes(9).toString("hex")}`;
    const dir = await repository((at) => {
      config(at, {}, "settings/own.json");
    });
    const own = ["--config", "settings/own.json"];
    expect((await run(dir, [...TRUSTED, ...own])).code).toBe(EXIT_OK);
    for (const [args, said] of [
      [["--baseline", "other.json"], "No gate baseline"],
      [["--baseline", join(tempDir(), "x.json")], "is outside it"],
      [["--config", join(tempDir(), "x.json")], "is outside it"],
      [["--config", "absent.json"], "cannot be read"],
      [["--config", urlFor("nw_canary_user", password)], "cannot be read"],
      [["--update-baseline"], "cannot be used together"],
    ] as const) {
      const result = await run(dir, [...TRUSTED, ...args]);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain(said);
      expect(result.err).not.toContain(password);
    }
    rmSync(join(dir, "settings"), { recursive: true });
    const removed = await checked(dir, ...TRUSTED, ...own);
    expect(removed.document.gate_changed.map((one) => one.change)).toContain("config-removed");
  });

  test("without git the skipped files are not listed, and that is said", async () => {
    const dir = await repository();
    const result = await run(dir, [], {});
    expect(result.code).toBe(EXIT_OK);
    expect(result.out).toContain("Skipped files are not listed");
  });
});

const gitlink = (dir: string, path: string, id: string): void => {
  git(dir, "update-index", "--add", "--cacheinfo", `160000,${id},${path}`);
};

describe("a tie the scan is kept from reading", { timeout: 120_000 }, () => {
  const submodule = (dir: string) => ({
    path: "vendor",
    reason: "submodule",
    commit: /^160000 ([0-9a-f]+) /.exec(git(dir, "ls-files", "-s", "vendor"))?.[1],
  });
  /** A repository of its own at `vendor`, whose `.gitignore` hides its one call. */
  const nested = (dir: string): string => {
    const vendor = join(dir, "vendor");
    write(vendor, "b.ts", call("second"));
    write(vendor, ".gitignore", "b.ts\n");
    git(vendor, "init", "-q");
    git(vendor, "add", "-f", ".gitignore", "b.ts");
    git(vendor, "commit", "-q", "-m", "c");
    return git(vendor, "rev-parse", "HEAD").trim();
  };

  test("a new submodule whose own .gitignore hides it, which a baseline may accept", async () => {
    const dir = await repository();
    nested(dir);
    const document = await bypass(dir, { failing: "newly-skipped" });
    expect(document.newly_skipped).toEqual([submodule(dir)]);
    expect((await run(dir, ["--update-baseline"])).code).toBe(EXIT_OK);
    commit(dir);
    git(dir, "tag", "-f", "base");
    expect((await checked(dir, ...TRUSTED)).code).toBe(EXIT_OK);
  });

  test("a submodule that is not checked out, and one the configuration ignores", async () => {
    const dir = await repository();
    mkdirSync(join(dir, "vendor"));
    gitlink(dir, "vendor", git(dir, "rev-parse", "HEAD").trim());
    const document = await bypass(dir, { failing: "newly-skipped" });
    expect(document.newly_skipped).toEqual([submodule(dir)]);
    // Accepted at this commit; another one is another content, which nobody has accepted.
    expect((await run(dir, ["--update-baseline"])).code).toBe(EXIT_OK);
    commit(dir);
    git(dir, "tag", "-f", "base");
    expect((await checked(dir, ...TRUSTED)).code).toBe(EXIT_OK);
    git(
      dir,
      "update-index",
      "--cacheinfo",
      `160000,${git(dir, "rev-parse", "HEAD").trim()},vendor`,
    );
    const moved = await checked(dir, ...TRUSTED);
    expect(moved.code).toBe(EXIT_GATE);
    expect(moved.document.newly_skipped).toEqual([submodule(dir)]);
    const text = await run(dir, TRUSTED);
    expect(text.out).toContain(`submodule  vendor  ${submodule(dir).commit ?? ""}`);
    config(dir, { ignore: ["vendor/"] });
    const ignored = await checked(dir, ...TRUSTED);
    expect(ignored.document.newly_skipped).toEqual([submodule(dir)]);
    commit(dir);
    git(dir, "tag", "-f", "base");
    expect((await checked(dir, ...TRUSTED)).document.newly_skipped).toEqual([]);
  });

  test("a directory replaced by a submodule", async () => {
    const dir = await repository((at) => {
      write(at, "vendor/c.ts", "export const c = 1;\n");
    });
    git(dir, "rm", "-r", "-q", "vendor");
    mkdirSync(join(dir, "vendor"));
    gitlink(dir, "vendor", git(dir, "rev-parse", "HEAD").trim());
    const document = await bypass(dir, { failing: "newly-skipped" });
    expect(document.newly_skipped).toEqual([submodule(dir)]);
  });

  test("the scanned directory replaced by a submodule that is not checked out", async () => {
    const dir = await repository(() => {}, ["app"]);
    git(dir, "rm", "-r", "-q", "app");
    mkdirSync(join(dir, "app"));
    gitlink(dir, "app", git(dir, "rev-parse", "HEAD").trim());
    commit(dir);
    for (const target of ["app", join("app", ".")]) {
      const result = await run(dir, [target, ...TRUSTED]);
      expect(result.code).toBe(EXIT_USAGE);
      expect(result.err).toContain("is a submodule");
    }
  });

  test("the first code tie of a directory that had no code is new, not left uncompared", async () => {
    const dir = tempDir();
    git(dir, "init", "-q");
    write(dir, "app/README.md", "x\n");
    expect((await run(dir, ["app", "--update-baseline"])).code).toBe(EXIT_OK);
    commit(dir);
    git(dir, "tag", "base");
    write(dir, "app/web/b.ts", call("second"));
    commit(dir);
    for (const args of [[], TRUSTED]) {
      const { code, document } = await checked(dir, "app", ...args);
      expect(code).toBe(EXIT_GATE);
      expect(document.failing).toEqual(["new"]);
      expect(document.not_compared).toEqual([]);
    }
  });

  const aliased = (dir: string): void => {
    json(dir, "web/tsconfig.json", { extends: "./configs/base.json" });
    json(dir, "web/configs/base.json", { compilerOptions: { paths: { "@/*": ["../*"] } } });
    json(dir, "fn/deno.json", { importMap: "./maps/map.json" });
    json(dir, "fn/maps/map.json", { imports: {} });
    write(dir, "fn/x.ts", "export const x = 1;\n");
  };

  test("a tracked file that alias resolution needs and .gitignore hides", async () => {
    const dir = await repository(aliased);
    write(dir, ".gitignore", "configs/\nmaps/\n");
    commit(dir);
    const { document } = await checked(dir, ...TRUSTED);
    expect(document.failing).toContain("newly-skipped");
    expect(document.newly_skipped).toEqual([
      { path: "fn/maps/map.json", reason: "gitignore" },
      { path: "web/configs/base.json", reason: "gitignore" },
    ]);
  });

  test("an untracked one stays without a gap", async () => {
    const dir = await repository((at) => {
      aliased(at);
      rmSync(join(at, "fn"), { recursive: true });
      write(at, ".gitignore", "configs/\n");
    });
    const { code, document } = await checked(dir, ...TRUSTED);
    expect(code).toBe(EXIT_OK);
    expect(document.newly_skipped).toEqual([]);
  });

  const named = (byte: number): Buffer[] => [Buffer.from([byte]), Buffer.from(".ts")];
  const undecodable = (dir: string, byte: number): void => {
    const name = [Buffer.from(join(dir, "web", "a")), ...named(byte)];
    writeFileSync(Buffer.concat(name), call("second"));
  };
  /** The same names in the index alone: macOS refuses such a file, and Windows cannot hold one. */
  const indexed = (dir: string, bytes: number[]): void => {
    const stored = { cwd: dir, env: GIT_ENV, input: call("second"), encoding: "utf8" as const };
    const id = execFileSync(REAL_GIT, ["hash-object", "-w", "--stdin"], stored).trim();
    const start = Buffer.from(`100644 ${id} 0\tweb/a`);
    const input = Buffer.concat(bytes.flatMap((byte) => [start, ...named(byte), Buffer.alloc(1)]));
    const options = { cwd: dir, env: GIT_ENV, input };
    execFileSync(REAL_GIT, ["update-index", "--add", "-z", "--index-info"], options);
  };

  test("names that are not UTF-8 are listed, each as its own", async () => {
    const onDisk = process.platform === "linux";
    const dir = await repository();
    if (onDisk) {
      undecodable(dir, 0xfe);
      undecodable(dir, 0xff);
    }
    // Windows takes a backslash for a separator, so no file is named like an escaped one there.
    if (!WINDOWS) {
      write(dir, "web/a\\xff.ts", "export const a = 1;\n");
      write(dir, ".gitignore", "web/a\\\\xff.ts\n");
      git(dir, "add", "-f", "web/a\\xff.ts");
    }
    commit(dir);
    // After the commit: its `add -A` would take out an entry that has no file.
    if (!onDisk) indexed(dir, [0xfe, 0xff]);
    const { code, document } = await checked(dir, ...TRUSTED);
    expect(code).toBe(EXIT_GATE);
    expect(document.newly_skipped.map(({ path, reason }) => [path, reason])).toEqual([
      ...(WINDOWS ? [] : [["web/a\\\\xff.ts", "gitignore"]]),
      ["web/a\\xfe.ts", "not-read"],
      ["web/a\\xff.ts", "not-read"],
    ]);
  });

  test("the form of the project's configuration that is not chosen is listed", async () => {
    const dir = await repository((at) => {
      write(at, "supabase/config.toml", '[api]\nschemas = ["public"]\n');
    });
    json(dir, "supabase/config.json", { api: { schemas: ["public"] } });
    const document = await bypass(dir, { failing: "newly-skipped", control: false });
    expect(document.newly_skipped).toEqual([{ path: "supabase/config.toml", reason: "not-read" }]);
  });
});

describe("what the trusted run is told", { timeout: 120_000 }, () => {
  test("a name of more than one ref is refused, and the full names work", async () => {
    const dir = await repository();
    const id = git(dir, "rev-parse", "base").trim();
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(dir, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
    git(dir, "branch", "base");
    git(dir, "update-ref", "refs/tags/origin/main", "HEAD");
    git(dir, "update-ref", "refs/heads/origin", "HEAD");
    for (const ref of ["base", "base~0", "origin/main", "origin"]) {
      const result = await run(dir, ["--trusted-ref", ref]);
      expect(result.code, ref).toBe(EXIT_USAGE);
      expect(result.err).toContain("more than one ref");
    }
    for (const ref of ["refs/tags/base", "refs/remotes/origin/main", id, "HEAD"]) {
      expect((await run(dir, ["--trusted-ref", ref])).code, ref).toBe(EXIT_OK);
    }
  });

  test("a ref that also reads as a commit id or a describe name is refused", async () => {
    const dir = await repository();
    const id = git(dir, "rev-parse", "base").trim();
    const names = [id.slice(0, 4), id.slice(0, 39).toUpperCase(), `v1-2-g${id.slice(0, 7)}`];
    // Without such a ref, git reads each as the commit.
    for (const ref of [id.slice(0, 7), `v1-2-g${id.slice(0, 7)}`]) {
      expect((await run(dir, ["--trusted-ref", ref])).code, ref).toBe(EXIT_OK);
    }
    for (const name of names) git(dir, "update-ref", `refs/heads/${name}`, "HEAD");
    for (const ref of [...names, `${names[0] ?? ""}~0`]) {
      const result = await run(dir, ["--trusted-ref", ref]);
      expect(result.code, ref).toBe(EXIT_USAGE);
      expect(result.err).toContain("also reads as a commit");
    }
    git(dir, "update-ref", `refs/heads/${id}`, "HEAD");
    for (const ref of [...names.map((name) => `refs/heads/${name}`), id]) {
      expect((await run(dir, ["--trusted-ref", ref])).code, ref).toBe(EXIT_OK);
    }
  });

  test("a describe name ends in at least 4 hex digits", async () => {
    const dir = await repository();
    for (const name of ["launch-ga", "v1-0-gabcd"]) {
      git(dir, "update-ref", `refs/heads/${name}`, "HEAD");
    }
    expect((await run(dir, ["--trusted-ref", "launch-ga"])).code).toBe(EXIT_OK);
    const refused = await run(dir, ["--trusted-ref", "v1-0-gabcd"]);
    expect(refused.code).toBe(EXIT_USAGE);
    expect(refused.err).toContain("also reads as a commit");
  });

  test("a file of the ref that a partial clone does not hold is said to be missing", async () => {
    const source = await repository();
    // The head's blob of the baseline is another than the ref's, so a checkout does not fetch it.
    write(source, BASELINE, `${readFileSync(join(source, BASELINE), "utf8")}\n`);
    commit(source);
    git(source, "config", "uploadpack.allowFilter", "true");
    const clone = join(tempDir(), "clone");
    const url = pathToFileURL(realpathSync(source)).href;
    git(source, "clone", "-q", "--filter=blob:none", url, clone);
    const blob = git(source, "rev-parse", `base:${BASELINE}`).trim();
    const missing = () => git(clone, "rev-list", "--objects", "--missing=print", "base");
    expect(missing()).toContain(`?${blob}`);
    const result = await run(clone, TRUSTED);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("is not in this clone, which is partial or damaged");
    // Nothing was fetched to answer.
    expect(missing()).toContain(`?${blob}`);
  });

  test.skipIf(WINDOWS)("the ref is never read as an option of git", async () => {
    const dir = await repository();
    const stub = recording();
    expect((await run(dir, TRUSTED, stub.env)).code).toBe(EXIT_OK);
    const [verify = []] = stub
      .seen()
      .map(({ argv }) => argv)
      .filter((argv) => argv.includes("--verify"));
    expect(verify.slice(-2)).toEqual(["--end-of-options", "base^{commit}"]);
  });

  test.skipIf(WINDOWS)("git that does not answer is stopped at the deadline", async () => {
    const dir = await repository();
    const bin = tempDir();
    write(bin, "git", `#!${process.execPath}\nsetTimeout(() => {}, 60_000);\n`);
    chmodSync(join(bin, "git"), 0o755);
    const deadline = performance.now() + 500;
    const open = openRepository({ env: { PATH: bin }, cwd: dir, deadline }, dir);
    await expect(open.run(["ls-files"])).rejects.toThrow(DeadlineError);
    expect(performance.now() - deadline).toBeLessThan(10_000);
  });

  test.skipIf(WINDOWS)(
    "--config through a link that leads into the repository is not moved",
    async () => {
      const dir = await repository((at) => {
        config(at, {}, "ci.json");
      });
      const outside = join(tempDir(), "link");
      symlinkSync(dir, outside);
      const { code, document } = await checked(
        dir,
        "--config",
        join(outside, "ci.json"),
        ...TRUSTED,
      );
      expect(document.gate_changed).toEqual([]);
      expect(code).toBe(EXIT_OK);
    },
  );

  test("a blob the clone does not hold is said to be missing", async () => {
    const dir = await repository();
    const id = git(dir, "rev-parse", `base:${BASELINE}`).trim();
    rmSync(join(dir, ".git", "objects", id.slice(0, 2), id.slice(2)), { force: true });
    const result = await run(dir, TRUSTED);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("is not in this clone");
    expect(result.err).not.toContain("larger than");
  });
});

/** A `git` on PATH that fails when it is asked to list the index, and else is the real one. */
function failingToList(): Record<string, string> {
  const bin = tempDir();
  write(
    bin,
    "git",
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
if (process.argv.includes("ls-files")) process.exit(128);
const run = spawnSync(${JSON.stringify(REAL_GIT)}, process.argv.slice(2), { stdio: "inherit" });
process.exit(run.status ?? 1);
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  return { PATH: `${bin}${delimiter}${PATH}`, HOME };
}

describe("a trusted run that cannot compare the skipped files", { timeout: 120_000 }, () => {
  test("over the cap of skipped files it fails, and without the flag they are not listed", async () => {
    const dir = await repository();
    const id = git(dir, "rev-parse", "HEAD").trim();
    const links = (from: number, to: number): void => {
      const lines = Array.from({ length: to - from }, (_, i) => `160000 ${id}\tv/${from + i}\n`);
      const options = { cwd: dir, env: GIT_ENV, input: lines.join("") };
      execFileSync(REAL_GIT, ["update-index", "--add", "--index-info"], options);
    };
    links(0, 10_000);
    expect((await checked(dir, ...TRUSTED)).code).toBe(EXIT_GATE);
    links(10_000, 10_001);
    const over = await run(dir, TRUSTED);
    expect(over.code).toBe(EXIT_USAGE);
    expect(over.err).toContain("More than 10000 tracked files are not read");
    expect((await checked(dir)).document.skipped_listed.current).toBe(false);
  });

  test.skipIf(WINDOWS)("git failing to list the files fails it", async () => {
    const dir = await repository();
    const env = failingToList();
    const result = await run(dir, TRUSTED, env);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("git cannot read the repository");
    expect((await run(dir, [], env)).code).toBe(EXIT_OK);
  });
});

describe("links, modes and limits", { timeout: 120_000 }, () => {
  const refused = async (dir: string, args: string[], message: string): Promise<void> => {
    const result = await run(dir, [...args, ...TRUSTED]);
    expect(result.code, result.err).toBe(EXIT_USAGE);
    expect(result.err).toContain(message);
  };

  test.skipIf(WINDOWS)("--config through a link of the repository is refused", async () => {
    const dir = await repository((at) => {
      config(at, {}, "cfg/ci.json");
    });
    symlinkSync("cfg", join(dir, "linked"));
    await refused(dir, ["--config", "linked/ci.json"], "goes through a symbolic link");
  });

  test.skipIf(WINDOWS)("a head configuration that became a link is unreadable", async () => {
    const dir = await repository((at) => {
      config(at, {});
    });
    renameSync(join(dir, CONFIG), join(dir, "other.json"));
    symlinkSync("other.json", join(dir, CONFIG));
    const { code, document } = await checked(dir, ...TRUSTED);
    expect(code).toBe(EXIT_GATE);
    expect(document.gate_changed).toContainEqual({ change: "config-unreadable", detail: null });
  });

  test.skipIf(WINDOWS)("a head baseline reached through a link is unreadable", async () => {
    const dir = tempDir();
    git(dir, "init", "-q");
    write(dir, "web/a.ts", call("first"));
    mkdirSync(join(dir, "gate"));
    const flags = ["--baseline", "gate/base.json"];
    expect((await run(dir, [...flags, "--update-baseline"])).code).toBe(EXIT_OK);
    commit(dir);
    git(dir, "tag", "base");
    renameSync(join(dir, "gate"), join(dir, "moved"));
    symlinkSync("moved", join(dir, "gate"));
    const { code, document } = await checked(dir, ...flags, ...TRUSTED);
    expect(code).toBe(EXIT_GATE);
    expect(document.gate_changed).toContainEqual({ change: "baseline-unreadable", detail: null });
  });

  test.skipIf(WINDOWS)("a link as the ref's baseline", async () => {
    const linked = await repository();
    renameSync(join(linked, BASELINE), join(linked, "b.json"));
    symlinkSync("b.json", join(linked, BASELINE));
    commit(linked);
    git(linked, "tag", "-f", "base");
    await refused(linked, [], "is a link, a submodule or a directory in the trusted ref");
  });

  test("a configuration of the ref over its limit", async () => {
    const large = await repository();
    write(large, CONFIG, `{"schema_version":1}${" ".repeat(MAX_CONFIG_BYTES)}`);
    commit(large);
    git(large, "tag", "-f", "base");
    config(large, {});
    await refused(large, [], `is larger than ${MAX_CONFIG_BYTES} bytes`);
  });

  const packed = async (prepare: (dir: string) => void) => {
    const dir = tempDir();
    git(dir, "init", "-q");
    write(dir, "web/a.ts", call("first"));
    teamPack(join(dir, "pack"));
    prepare(dir);
    expect((await run(dir, ["--rules", "pack", "--update-baseline"])).code).toBe(EXIT_OK);
    commit(dir);
    git(dir, "tag", "base");
    return dir;
  };
  const held = async (dir: string): Promise<boolean> => {
    const { document } = await checked(dir, "--rules", "pack", ...TRUSTED);
    return !document.gate_changed.some((one) => one.change === "rules-changed");
  };

  test.each([
    ["seven directories deep", "1/2/3/4/5/6/7/x", true],
    ["eight directories deep", "1/2/3/4/5/6/7/8/x", false],
  ])("a pack %s is held: %s", async (_, path, expected) => {
    const dir = await packed((at) => {
      write(at, `pack/${path}`, "");
    });
    expect(await held(dir)).toBe(expected);
  });

  test("a pack over the bytes that are compared is not held", async () => {
    const dir = await packed((at) => {
      write(at, "pack/large.bin", Buffer.alloc(32 * 1024 * 1024));
    });
    expect(await held(dir)).toBe(false);
  });

  test.skipIf(WINDOWS)(
    "a link of the ref's pack that became a file of the same bytes is not held",
    async () => {
      const dir = await packed(() => {});
      symlinkSync("x", join(dir, "pack", "extra"));
      commit(dir);
      git(dir, "tag", "-f", "base");
      rmSync(join(dir, "pack", "extra"));
      write(dir, "pack/extra", "x");
      expect(await held(dir)).toBe(false);
    },
  );
});

describe.skipIf(WINDOWS)("what git is run with", { timeout: 120_000 }, () => {
  test("the repository is named to it, never looked for", async () => {
    const dir = await repository();
    const stub = recording();
    expect((await run(dir, TRUSTED, stub.env)).code).toBe(EXIT_OK);
    for (const { argv } of stub.seen()) {
      expect(argv.slice(2, 4)).toEqual([`--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`]);
    }
  });

  test("only absolute directories of PATH that are not the project's or the working one", async () => {
    const dir = await repository();
    const elsewhere = realpathSync(tempDir());
    const beside = tempDir();
    const inward = join(beside, "inward");
    symlinkSync(join(dir, "web"), inward);
    const toElsewhere = join(beside, "elsewhere");
    symlinkSync(elsewhere, toElsewhere);
    mkdirSync(join(dir, "bin"));
    const outward = join(dir, "outward");
    symlinkSync(beside, outward);
    const hostile = [
      "",
      ".",
      "web",
      dir,
      join(dir, "bin"),
      outward,
      inward,
      elsewhere,
      toElsewhere,
    ];
    const stub = recording();
    const path = [...hostile, stub.env["PATH"]].join(delimiter);
    const result = await capture(["check", dir, ...TRUSTED], {
      cwd: elsewhere,
      env: { PATH: path, HOME },
    });
    expect(result.code, result.err).toBe(EXIT_OK);
    for (const { env } of stub.seen()) {
      const kept = (env["PATH"] ?? "").split(delimiter);
      for (const entry of hostile) expect(kept).not.toContain(entry);
    }
  });
});

describe("the names git lists", () => {
  /** A repository whose index is these names. */
  const listing = (names: Buffer[], stopped = () => {}): Repository => {
    const stage = Buffer.from(`100644 ${"0".repeat(40)} 0\t`);
    const end = Buffer.alloc(1);
    const listed = Buffer.concat(names.flatMap((name) => [stage, name, end]));
    return { root: "/", stopped, run: () => Promise.resolve(listed) };
  };

  test("a byte order mark at the start of a name is part of it", async () => {
    const names = [Buffer.from("\ufeffa.ts"), Buffer.from([0xef, 0xbb, 0xbf, 0xff])];
    const files = await trackedFiles(listing(names), "");
    expect(files.map(({ path }) => path)).toEqual(["\ufeffa.ts", "\ufeff\\xff"]);
  });

  test("what is no UTF-8 is escaped byte by byte, and what is stays as it is", async () => {
    const bytes = [
      ...Buffer.from("é€😀\\"),
      // A continuation alone, an overlong form, a surrogate, past the last code point, cut short.
      ...[0x80, 0xc0, 0xaf, 0xe0, 0x80, 0x80, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80, 0xe2, 0x82],
    ];
    const [file] = await trackedFiles(listing([Buffer.from(bytes)]), "");
    expect(file?.path).toBe(
      "é€😀\\\\\\x80\\xc0\\xaf\\xe0\\x80\\x80\\xed\\xa0\\x80\\xf4\\x90\\x80\\x80\\xe2\\x82",
    );
  });

  test("ten thousand long hostile names are listed quickly", { timeout: 60_000 }, async () => {
    const names = Array.from({ length: 10_000 }, (_, i) =>
      Buffer.concat([Buffer.from(`${i}/`), Buffer.alloc(4_000, 0xff)]),
    );
    const repository = listing(names);
    const start = performance.now();
    expect(await trackedFiles(repository, "")).toHaveLength(10_000);
    expect(performance.now() - start).toBeLessThan(15_000);
  });

  test("the listing stops at the deadline", async () => {
    const stopped = () => {
      throw new DeadlineError("over");
    };
    const names = [Buffer.from("a")];
    await expect(trackedFiles(listing(names, stopped), "")).rejects.toThrow("over");
  });
});
