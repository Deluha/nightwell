// What a hostile directory can hold, all at once: the audit ends, reads nothing outside it and names
// what it did not read.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";
import { parseReport } from "../../src/index.ts";
import { capture, tempDir } from "./harness.ts";

const MAIN = resolve("src/cli/main.ts");
const CLIENT = `import { createClient } from "@supabase/supabase-js";
export const db = createClient(process.env.URL, process.env.KEY);
`;

// Windows creates no FIFO, and a link there needs a privilege.
test.skipIf(process.platform === "win32")(
  "a FIFO, an outward link, a link loop and an outward extends end in named gaps",
  { timeout: 60_000 },
  async () => {
    const outside = tempDir();
    const root = join(outside, "project");
    const write = (path: string, text: string): void => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    write(join(outside, "marker.ts"), `${CLIENT}db.from("outside_marker").select();\n`);
    // Read, it would link `@db` to the project's client.
    const paths = { "@db": ["./project/client.ts"] };
    const base = join(outside, "base.json");
    write(base, JSON.stringify({ compilerOptions: { paths } }));
    write(join(root, "client.ts"), CLIENT);
    write(join(root, "tsconfig.json"), JSON.stringify({ extends: "../base.json" }));
    write(
      join(root, "uses.ts"),
      'import { db } from "@db";\ndb.from("aliased_marker").select();\n',
    );
    write(join(root, "own.ts"), 'import { db } from "./client";\ndb.from("own").select();\n');
    symlinkSync(join(outside, "marker.ts"), join(root, "linked.ts"));
    symlinkSync(".", join(root, "loop"));
    symlinkSync("self.ts", join(root, "self.ts"));
    execFileSync("mkfifo", [join(root, "pipe.ts"), join(root, "package.json")]);

    // A child process, which can be killed: opening a FIFO that no one writes to never returns, and no
    // time limit of the test can end that.
    const run = spawnSync(process.execPath, [MAIN, "audit", "--format", "json"], {
      cwd: root,
      encoding: "utf8",
      env: {},
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    expect(run.signal).toBeNull();
    const report = parseReport(run.stdout);
    expect(run.stdout + run.stderr).not.toContain("marker");
    expect(report.findings.map((one) => one.subject.name)).toContain('client.from("own").select');
    expect(report.code?.links_skipped).toBe(3);
    expect(run.status).toBe(4);
    // Links are counted; the rest is named.
    expect(report.coverage.map((gap) => gap.detail).sort()).toEqual([
      "its extends names a path that is not followed (outside the scanned directory, absolute, or with a backslash or NUL): tsconfig.json",
      "not a regular file: package.json",
      "not a regular file: pipe.ts",
    ]);

    // An absolute path gets the same gap, and its text is not shown.
    write(join(root, "tsconfig.json"), JSON.stringify({ extends: base }));
    const absolute = await capture(["audit", "--format", "json"], { cwd: root });
    expect(absolute.out + absolute.err).not.toContain("base.json");
    expect({ ...parseReport(absolute.out), created_at: report.created_at }).toEqual(report);

    // The same with no file there: whether one exists outside is not looked at.
    rmSync(base);
    const without = parseReport((await capture(["audit", "--format", "json"], { cwd: root })).out);
    expect({ ...without, created_at: report.created_at }).toEqual(report);
  },
);
