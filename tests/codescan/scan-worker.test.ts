import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { capture } from "../cli/harness.ts";

vi.mock("../../src/codescan/parse.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/codescan/parse.ts")>()),
  createParser: () => ({
    parse: () => Promise.reject(new Error("the parser worker did not start: /secret/path")),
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
