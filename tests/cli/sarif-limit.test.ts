// A SARIF run holds a limited number of results, and what it leaves out is said on stderr.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { MAX_SARIF_RESULTS } from "../../src/report/sarif.ts";
import { capture, tempDir } from "./harness.ts";

test("audit and check say how many results were left out", { timeout: 300_000 }, async () => {
  const cwd = tempDir();
  const calls = Array.from(
    { length: MAX_SARIF_RESULTS + 1 },
    (_, i) => `createClient("u${i}", "k");`,
  );
  const client = 'import { createClient } from "@supabase/supabase-js";';
  writeFileSync(join(cwd, "a.ts"), [client, ...calls].join("\n"));
  const left = new RegExp(`\\d+ results past the limit of ${MAX_SARIF_RESULTS} of a SARIF run`);
  const audit = await capture(["audit", "--format", "sarif"], { cwd });
  expect(audit.err).toMatch(left);
  writeFileSync(join(cwd, "a.ts"), "export {};");
  await capture(["check", ".", "--update-baseline"], { cwd });
  writeFileSync(join(cwd, "a.ts"), [client, ...calls].join("\n"));
  const check = await capture(["check", ".", "--format", "sarif"], { cwd });
  expect(check.err).toMatch(left);
});
