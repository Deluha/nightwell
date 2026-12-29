// The committed primary snapshot, offline: what only it holds (the shared checks over every variant
// are in variants.test.ts): the cron job canary JWT stays out of its commands and the goldens.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseSnapshot } from "../../src/index.ts";
import { SNAPSHOT_PATH } from "./paths.ts";

const text = readFileSync(SNAPSHOT_PATH, "utf8");
const canaries = (
  JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as { canaries: { value: string }[] }
).canaries.map((canary) => canary.value);

describe("the committed primary snapshot", () => {
  test("keeps the cron job canary JWT out of the snapshot's commands and the goldens", () => {
    const jwt = canaries.find((value) => value.startsWith("eyJ")) ?? "";
    expect(jwt).not.toBe("");
    const commands = parseSnapshot(text).cron_jobs.map((job) => JSON.stringify(job.command));
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) expect(command).not.toContain(jwt);
    for (const entry of readdirSync("tests/golden", { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const golden = readFileSync(file, "utf8");
      for (const value of canaries) expect(golden, file).not.toContain(value);
    }
  });
});
