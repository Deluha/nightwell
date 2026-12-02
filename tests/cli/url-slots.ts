import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../../src/model/canonical.ts";
import { completeSnapshot, tempDir } from "./harness.ts";

/**
 * Every place on the command line where a connection string could be typed by mistake, each as a
 * complete argument vector. A report file exists for the commands that read one.
 */
export function urlSlots(url: string): { slot: string; argv: string[] }[] {
  const dir = tempDir();
  const snapshotFile = join(dir, "snapshot.json");
  writeFileSync(snapshotFile, canonicalJson(completeSnapshot()), { mode: 0o600 });
  return [
    { slot: "the command", argv: [url] },
    { slot: "an extra positional", argv: ["audit", url] },
    { slot: "render's file", argv: ["render", url] },
    { slot: "--snapshot", argv: ["audit", "--snapshot", url] },
    { slot: "--out of audit", argv: ["audit", "--snapshot", snapshotFile, "--out", url] },
    { slot: "--out of snapshot", argv: ["snapshot", "--db", "env:NOPE", "--out", url] },
    {
      slot: "--out with --force",
      argv: ["audit", "--snapshot", snapshotFile, "--out", url, "--force"],
    },
    { slot: "--label", argv: ["audit", "--snapshot", snapshotFile, "--label", url] },
    {
      slot: "--exposed-schemas",
      argv: ["audit", "--snapshot", snapshotFile, "--exposed-schemas", url],
    },
    { slot: "--db file:", argv: ["audit", "--db", `file:${url}`] },
    { slot: "--format", argv: ["audit", "--snapshot", snapshotFile, "--format", url] },
    { slot: "--timeout", argv: ["audit", "--db", "env:NOPE", "--timeout", url] },
    { slot: "an unknown flag", argv: ["audit", `--${url}`] },
    { slot: "an unknown flag with a value", argv: ["audit", `--other=${url}`] },
    { slot: "a flag the command does not take", argv: ["render", snapshotFile, `--db=${url}`] },
  ];
}

/** Every form a connection string, its user and its password could take in an output. */
export function urlForms(url: string): string[] {
  const { username, password } = new URL(url);
  return [url, encodeURIComponent(url), username, password, encodeURIComponent(password)].filter(
    (form) => form !== "",
  );
}
