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
  // The keyword/value form, built from the URL's parts. No slot that writes a file takes it: its text
  // would become a file name.
  const { hostname, username, password } = new URL(url);
  const keyword = `host=${hostname} user=${username} password=${password}`;
  return [
    { slot: "the command (keyword/value form)", argv: [keyword] },
    { slot: "render's file (keyword/value form)", argv: ["render", keyword] },
    { slot: "--snapshot (keyword/value form)", argv: ["audit", "--snapshot", keyword] },
    {
      slot: "--label (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--label", keyword],
    },
    {
      slot: "--config (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--config", keyword],
    },
    {
      slot: "--rules of audit (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--rules", keyword],
    },
    {
      slot: "--rules of rules list (keyword/value form)",
      argv: ["rules", "list", "--rules", keyword],
    },
    {
      slot: "--ssl-ca (keyword/value form)",
      argv: ["audit", "--db", "env:NOPE", "--ssl-ca", keyword],
    },
    { slot: "rules explain <id> (keyword/value form)", argv: ["rules", "explain", keyword] },
    { slot: "--db file: (keyword/value form)", argv: ["audit", "--db", `file:${keyword}`] },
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
    { slot: "--config", argv: ["audit", "--snapshot", snapshotFile, "--config", url] },
    { slot: "--rules of audit", argv: ["audit", "--snapshot", snapshotFile, "--rules", url] },
    { slot: "--rules of rules list", argv: ["rules", "list", "--rules", url] },
    { slot: "--ssl-ca", argv: ["audit", "--db", "env:NOPE", "--ssl-ca", url] },
    { slot: "rules explain <id>", argv: ["rules", "explain", url] },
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
