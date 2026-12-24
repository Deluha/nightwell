import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { scanProject } from "../../src/codescan/scan.ts";
import { loadCodePack } from "../../src/engine/pack.ts";
import { capture } from "../cli/harness.ts";

const reply = vi.hoisted(() => ({ reason: "" }));
vi.mock("../../src/codescan/parse.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/codescan/parse.ts")>()),
  createParser: () => ({
    parse: () =>
      reply.reason === ""
        ? Promise.reject(new Error("the parser worker did not start: /secret/path"))
        : Promise.resolve({ ok: false, reason: reply.reason, line: null, column: null }),
    close: () => Promise.resolve(),
  }),
}));

test("a parser that cannot start is a runtime error that names no path or cause", async () => {
  const root = mkdtempSync(join(tmpdir(), "nightwell-worker-"));
  try {
    writeFileSync(join(root, "a.js"), "a();");
    expect(await capture(["audit"], { cwd: root })).toEqual({
      code: 3,
      out: "",
      err: "nightwell: The code scan cannot start its parser.\n",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a fault in the walk is a failed parse, told apart from a limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "nightwell-worker-"));
  try {
    writeFileSync(join(root, "a.js"), "a();");
    reply.reason = "internal-error";
    const { coverage } = await scanProject({ root, pack: loadCodePack().code, ignore: [] });
    expect(coverage.map((entry) => `${entry.status} ${entry.detail ?? ""}`)).toEqual([
      "parse-failed not parsed, internal-error: a.js",
    ]);
  } finally {
    reply.reason = "";
    rmSync(root, { recursive: true, force: true });
  }
});
