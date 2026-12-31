import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { OUTPUT_FORMATS } from "../../src/model/enumerations.ts";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const preload = pathToFileURL(at("no-network.ts")).href;
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A process of its own, so that what the CLI's dependencies import is replaced too.
function offline(args: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "nightwell-offline-"));
  made.push(cwd);
  writeFileSync(join(cwd, "app.ts"), "export const a = 1;\n");
  return spawnSync(process.execPath, ["--import", preload, ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env["PATH"], SystemRoot: process.env["SystemRoot"] },
  });
}

test("the replaced functions do report an attempt", { timeout: 60_000 }, () => {
  const script = `
    import { spawn } from "node:child_process";
    import { lookup } from "node:dns/promises";
    import { get } from "node:https";
    import { createSocket } from "node:dgram";
    import { Resolver } from "node:dns";
    import { connect } from "node:net";
    import { Worker } from "node:worker_threads";
    for (const attempt of [
      () => fetch("http://example.invalid"),
      () => get("https://example.invalid"),
      () => connect(1, "example.invalid"),
      () => lookup("example.invalid"),
      () => createSocket("udp4"),
      () => new Resolver().resolve4("example.invalid", () => {}),
      () => spawn("nightwell-none"),
    ]) {
      try { attempt(); } catch {}
    }
    // As the parser's worker is made: nothing inherited, and its own output left unread.
    const inWorker = 'import { connect } from "node:net"; connect(1, "example.invalid");';
    const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(inWorker)), {
      env: {},
      execArgv: [],
      stderr: true,
    });
    worker.on("error", () => {});`;
  const { stderr } = offline(["--input-type=module", "--eval", script]);
  expect(stderr.match(/network attempted: \S+/g)).toEqual([
    "network attempted: fetch",
    "network attempted: https.get",
    "network attempted: net.connect",
    "network attempted: dns.promises.lookup",
    "network attempted: dgram.createSocket",
    "network attempted: dns.Resolver.resolve4",
    "network attempted: child_process.spawn",
    "network attempted: net.connect",
  ]);
});

test.each(OUTPUT_FORMATS)(
  "audit of a snapshot and of files as %s reaches no network",
  { timeout: 60_000 },
  (format) => {
    const main = at("../../src/cli/main.ts");
    const snapshot = at("../snapshots/fixture-pg17.json");
    const result = offline([main, "audit", "--snapshot", snapshot, "--format", format]);
    expect(result.stderr).not.toContain("network attempted");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toBe("");
    if (format !== "json") return;
    // The file was parsed, so the worker that parses ran under the same replacements.
    expect(JSON.parse(result.stdout)).toMatchObject({ code: { files: { parsed: 1 } } });
  },
);

test("audit of a database reaches no network besides the collector", { timeout: 60_000 }, () => {
  // The collector is a stand-in here: what the real one contacts is not tested.
  const script = `
    import { readFileSync } from "node:fs";
    import * as publicApi from ${JSON.stringify(pathToFileURL(at("../../src/index.ts")).href)};
    import { run } from ${JSON.stringify(pathToFileURL(at("../../src/cli/run.ts")).href)};
    const text = readFileSync(${JSON.stringify(at("../snapshots/fixture-pg17.json"))}, "utf8");
    const collectSnapshot = async () => {
      process.stderr.write("stand-in called\\n");
      return JSON.parse(text);
    };
    process.exitCode = await run(
      ["audit", "--db", "postgresql://stand-in/db", "--format", "json"],
      {
        out: (t) => process.stdout.write(t),
        err: (t) => process.stderr.write(t),
        cwd: process.cwd(),
        env: {},
        stdin: async () => "",
      },
      { ...publicApi, collectSnapshot },
    );`;
  const result = offline(["--input-type=module", "--eval", script]);
  expect(result.stderr).not.toContain("network attempted");
  expect(result.stderr).toContain("stand-in called");
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toHaveProperty("findings");
});
