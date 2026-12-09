// The committed primary snapshot, offline: it parses, is fixed in time, holds no canary in any form
// (the live collector test checks fresh collections; this checks the file) and has its provenance.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseSnapshot } from "../../src/index.ts";
import { CREATED_AT, PROVENANCE_PATH, SNAPSHOT_COMMAND, SNAPSHOT_PATH } from "./paths.ts";

const text = readFileSync(SNAPSHOT_PATH, "utf8");
const canaries = (
  JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as { canaries: { value: string }[] }
).canaries.map((canary) => canary.value);

describe("the committed primary snapshot", () => {
  test("parses, has a fixed creation time and was taken on PostgreSQL 17", () => {
    const snapshot = parseSnapshot(text);
    expect(snapshot.header.created_at).toBe(CREATED_AT);
    expect(Math.floor(snapshot.header.server_version_num / 10000)).toBe(17);
    expect(snapshot.coverage.filter((entry) => entry.status !== "complete")).toEqual([]);
  });

  test("holds no canary, in raw or encoded form", () => {
    expect(canaries.length).toBeGreaterThan(0);
    for (const value of canaries) {
      const forms = [
        value,
        Buffer.from(value).toString("base64"),
        Buffer.from(value).toString("base64url"),
        encodeURIComponent(value),
        value.toLowerCase(),
      ];
      for (const form of forms) expect(text, form).not.toContain(form);
    }
  });

  test("keeps the cron job canary JWT out of the snapshot's commands and the goldens", () => {
    const jwt = canaries.find((value) => value.startsWith("eyJ")) ?? "";
    expect(jwt).not.toBe("");
    const commands = parseSnapshot(text).cron_jobs.map((job) => JSON.stringify(job.command));
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) expect(command).not.toContain(jwt);
    for (const file of readdirSync("tests/golden")) {
      const golden = readFileSync(`tests/golden/${file}`, "utf8");
      for (const value of canaries) expect(golden, file).not.toContain(value);
    }
  });

  test("has its provenance beside it", () => {
    const provenance = JSON.parse(readFileSync(PROVENANCE_PATH, "utf8")) as Record<string, unknown>;
    expect(Object.keys(provenance).sort()).toEqual([
      "cli_version",
      "command",
      "date",
      "images",
      "server_version_num",
      "tool_version",
    ]);
    expect(provenance["command"]).toBe(SNAPSHOT_COMMAND);
    expect(provenance["server_version_num"]).toBe(parseSnapshot(text).header.server_version_num);
  });
});
