import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { format, resolveConfig } from "prettier";
import { describe, expect, test } from "vitest";
import { EXIT_GAPS, EXIT_OK, EXIT_USAGE } from "../../src/cli/exit.ts";
import { analyze, loadRulePack } from "../../src/index.ts";
import { buildSchemas } from "../../src/model/index.ts";
import { expectGolden } from "../report/golden.ts";
import { relation, routine } from "../engine/build.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import {
  dependency,
  foreignKey,
  referencing,
  snapshotWith,
  toFunction,
  toUserColumn,
  userTable,
} from "../shims/build.ts";
import { SNAPSHOT_VARIANTS } from "../snapshots/paths.ts";
import { capture, fakeCollector, partialSnapshot, tempDir } from "./harness.ts";

const FIXTURE = resolve(SNAPSHOT_VARIANTS[17].snapshot);
const NEEDY = snapshotWith({ dependencies: [dependency(toFunction("auth", "uid"))] });
const ENV = { NIGHTWELL_DATABASE_URL: "postgresql://stand-in/db" };
const FILES = [
  "01-roles.apply.sql",
  "01-roles.remove.sql",
  "03-auth-helpers.apply.sql",
  "03-auth-helpers.remove.sql",
  "06-self-check.apply.sql",
  "06-self-check.remove.sql",
  "index.json",
];

const scan = (argv: string[], snapshot = NEEDY) =>
  capture(["shims", ...argv], { env: ENV, api: fakeCollector(snapshot).api });
const read = (dir: string) =>
  Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")]));
/** Windows keeps no Unix permission bits. */
const posix = process.platform !== "win32";
const mode = (path: string) => lstatSync(path).mode & 0o777;

describe("shims", () => {
  test("has its own help, which names no file for --out", async () => {
    const help = await capture(["shims", "--help"]);
    expect(help.code).toBe(EXIT_OK);
    expectGolden("tests/golden/help-shims.txt", help.out);
  });

  test("needs --out and a database", async () => {
    const missing = await capture(["shims"]);
    expect(missing.code).toBe(EXIT_USAGE);
    expect(missing.err).toContain("The command 'shims' needs --out <dir>.");
    const out = join(tempDir(), "shims");
    expect((await capture(["shims", "--out", out])).code).toBe(EXIT_USAGE);
    expect(existsSync(out)).toBe(false);
  });

  test("creates the directory and writes the same bytes twice", async () => {
    const [first, second] = [join(tempDir(), "a"), join(tempDir(), "b")];
    const run = await scan(["--out", first]);
    expect(run).toMatchObject({ code: EXIT_OK, out: "" });
    expect(run.err).toContain("nothing was applied");
    expect((await scan(["--out", second])).code).toBe(EXIT_OK);
    expect(readdirSync(first).sort()).toEqual(FILES);
    expect(read(first)).toEqual(read(second));
    if (posix) {
      expect(mode(first)).toBe(0o700);
      for (const name of FILES) expect(mode(join(first, name))).toBe(0o600);
    }
  });

  test("writes the index of the fixture snapshot, valid against its schema", async () => {
    const out = join(tempDir(), "shims");
    expect((await capture(["shims", "--snapshot", FIXTURE, "--out", out])).code).toBe(EXIT_OK);
    const text = readFileSync(join(out, "index.json"), "utf8");
    // Laid out as `prettier --check .` expects; the content is unchanged.
    const path = "tests/golden/shims/index.json";
    const config = await resolveConfig(path);
    expectGolden(path, await format(text, { ...config, parser: "json" }));
    const validate = new Ajv2020({ strict: true }).compile(buildSchemas("v0")["shim-output"]);
    expect(validate(JSON.parse(text)), JSON.stringify(validate.errors)).toBe(true);
  });

  test("writes only the index when no shim is needed, and says so", async () => {
    const out = tempDir();
    const run = await scan(["--out", out], snapshotWith());
    expect(run.code).toBe(EXIT_OK);
    expect(run.err).toContain("no shim was selected");
    expect(run.err).toContain("a function body held as text");
    expect(readdirSync(out)).toEqual(["index.json"]);
  });

  test("--quiet silences the notes and keeps the warnings about the role", async () => {
    expect(await scan(["--out", tempDir(), "--quiet"])).toEqual({
      code: EXIT_OK,
      out: "",
      err: "",
    });
    const run = await capture(["shims", "--snapshot", FIXTURE, "--out", tempDir(), "--quiet"]);
    expect(run.err).toContain("warning: The connecting role");
    expect(run.err.trim().split("\n")).toHaveLength(1);
  });

  test("--no-bypass-role writes the variant in place of the original", async () => {
    const out = tempDir();
    const run = await capture(["shims", "--snapshot", FIXTURE, "--no-bypass-role", "--out", out]);
    expect(run.code).toBe(EXIT_OK);
    expect(readdirSync(out)).toContain("02-roles-no-bypass.apply.sql");
    expect(readdirSync(out)).not.toContain("01-roles.apply.sql");
  });

  test("incomplete coverage writes, says so and exits with the gap code", async () => {
    const out = tempDir();
    const run = await scan(["--out", out], partialSnapshot());
    expect(run.code).toBe(EXIT_GAPS);
    expect(run.err).toContain("a shim may be missing");
    expect(readFileSync(join(out, "index.json"), "utf8")).toContain('"coverage_complete": false');
    const allowed = await scan(["--out", tempDir(), "--allow-gaps"], partialSnapshot());
    expect(allowed.code).toBe(EXIT_OK);
  });

  test.each(["index.json", "07-no-bypass-policies.apply.sql"])(
    "refuses before the scan when %s exists",
    async (name) => {
      const out = tempDir();
      writeFileSync(join(out, name), "mine");
      const collector = fakeCollector(NEEDY);
      const run = await capture(["shims", "--out", out], { env: ENV, api: collector.api });
      expect(run.code).toBe(EXIT_USAGE);
      expect(run.err).toContain("already exists");
      expect(collector.calls).toEqual([]);
      expect(read(out)).toEqual({ [name]: "mine" });
    },
  );

  test("--force replaces its own files", async () => {
    const out = tempDir();
    writeFileSync(join(out, "index.json"), "old");
    writeFileSync(join(out, "notes.txt"), "mine");
    expect((await scan(["--out", out, "--force"])).code).toBe(EXIT_OK);
    expect(read(out)["notes.txt"]).toBe("mine");
    expect(read(out)["index.json"]).toContain('"schema_version": 1');
  });

  test.each(["02-roles-no-bypass.apply.sql", "09-gone.remove.sql"])(
    "--force writes nothing beside the stale script %s",
    async (name) => {
      const out = tempDir();
      writeFileSync(join(out, name), "old");
      const run = await scan(["--out", out, "--force"]);
      expect(run.code).toBe(EXIT_USAGE);
      expect(run.err).toContain(name);
      expect(read(out)).toEqual({ [name]: "old" });
    },
  );

  test("never goes through a link or into a file", async () => {
    const dir = tempDir();
    const target = join(dir, "target");
    mkdirSync(target);
    symlinkSync(target, join(dir, "link"));
    writeFileSync(join(dir, "file"), "x");
    for (const out of ["link", "link/", "file"]) {
      const run = await scan(["--out", `${dir}/${out}`, "--force"]);
      expect(run.code).toBe(EXIT_USAGE);
    }
    expect(readdirSync(target)).toEqual([]);

    symlinkSync(join(dir, "file"), join(target, "index.json"));
    expect((await scan(["--out", target, "--force"])).code).toBe(EXIT_USAGE);
    expect(readFileSync(join(dir, "file"), "utf8")).toBe("x");
  });

  test("creates no parent directory", async () => {
    const out = join(tempDir(), "no", "shims");
    const run = await scan(["--out", out]);
    expect(run.code).toBe(EXIT_USAGE);
    expect(run.err).toContain("cannot be created");
  });

  test("says what it cannot see in a function body, which selects nothing", async () => {
    const snapshot = snapshotWith({
      routines: [routine("public", "f", "K:select email K:from auth . users")],
    });
    expect(analyze(snapshot, loadRulePack()).findings).toEqual([]);
    const out = tempDir();
    const run = await scan(["--out", out], snapshot);
    expect(run.code).toBe(EXIT_OK);
    expect(readdirSync(out)).toEqual(["index.json"]);
    expect(run.err).toContain("a table or column that only such a body reads selects no shim");
    const selected = await scan(["--out", tempDir()]);
    expect(selected.err).toContain("a table or column that only such a body reads selects no shim");
  });

  test("names what the stand-in leaves out, quoted", async () => {
    const hostile = 'a"\n\u001b[2J';
    const snapshot = snapshotWith({
      relations: [userTable({ [hostile]: "public.mood" })],
      constraints: [foreignKey(hostile, "K:foreign K:key ( c ) K:references auth . users ( R:x )")],
      dependencies: [dependency(toUserColumn(hostile))],
    });
    const { err } = await scan(["--out", tempDir()], snapshot);
    const quoted = '"a\\"\\x0a\\x1b[2J"';
    expect(err).toContain(`nightwell: left out the column ${quoted}: type-not-built-in\n`);
    expect(err).toContain(
      `nightwell: the foreign key "public.t.a\\"\\x0a\\x1b[2J" is not covered: definition-not-read\n`,
    );
    expect(err).not.toContain("\u001b");
  });

  test.each(["audit", "snapshot", "shims", "render report.json"])(
    "%s takes no empty --out",
    async (line) => {
      const run = await capture([...line.split(" "), "--out", ""], {
        env: ENV,
        api: fakeCollector(NEEDY).api,
      });
      expect(run.code).toBe(EXIT_USAGE);
      expect(run.err).toContain("The flag --out needs a path, not an empty value.");
    },
  );

  const notAssessed = "were not assessed, because no platform inventory matched: ";
  const mayBe = "the table may be the platform's";
  /** The fixture with a key of a table of the user's, in a managed schema, to the user table. */
  const withOwnKey = (): CatalogSnapshot => {
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as CatalogSnapshot;
    const own = foreignKey("notes_fkey", referencing("id"), { schema: "auth", table: "notes" });
    return {
      ...fixture,
      relations: [...fixture.relations, relation("auth", "notes")],
      constraints: [...fixture.constraints, own],
    };
  };
  const line = 'nightwell: the foreign key "auth.notes.notes_fkey" is not covered: managed-schema';

  test("names a key of a managed schema when the inventory matches", async () => {
    const { err } = await scan(["--out", tempDir()], withOwnKey());
    expect(err).toContain(`${line}\n`);
    expect(err).not.toContain(mayBe);
    expect(err).not.toContain(notAssessed);
  });

  test("says the table may be the platform's when the inventory differs", async () => {
    const snapshot = withOwnKey();
    snapshot.extensions = snapshot.extensions.map((one) => ({ ...one, version: "0" }));
    const { err } = await scan(["--out", tempDir()], snapshot);
    expect(err).toContain(
      `${line} (the platform inventory differs from this database, so ${mayBe})`,
    );
    expect(err).not.toContain(notAssessed);
  });

  test("counts the keys it cannot assess when no inventory matches", async () => {
    const own = foreignKey("notes_fkey", referencing("id"), { schema: "auth", table: "notes" });
    const { err } = await scan(["--out", tempDir()], snapshotWith({ constraints: [own] }));
    expect(err).toContain(`${notAssessed}1.\n`);
    expect(err).not.toContain("notes_fkey");
    const none = await scan(["--out", tempDir()]);
    expect(none.err).not.toContain(notAssessed);
  });
});
