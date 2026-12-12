import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTION_STRING_PLACEHOLDER } from "../../src/cli/files.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { completeSnapshot, tempDir } from "./harness.ts";

const SHOWN = CONNECTION_STRING_PLACEHOLDER;
const OUT_FAILS = `The output file ${SHOWN} cannot be created.`;

const READ_FAILS = `The file ${SHOWN} cannot be read.`;

export interface UrlSlot {
  slot: string;
  argv: string[];
  /**
   * A fragment of standard error that proves the flag under test was reached; null where no message
   * names the flag.
   */
  reaches: string | null;
}

/**
 * Every place on the command line where a connection string could be typed by mistake, each as a
 * complete argument vector. A report file exists for the commands that read one.
 */
export function urlSlots(url: string): UrlSlot[] {
  const dir = tempDir();
  const snapshotFile = join(dir, "snapshot.json");
  writeFileSync(snapshotFile, canonicalJson(completeSnapshot()), { mode: 0o600 });
  // The keyword/value form, built from the URL's parts. No slot that writes a file takes it: its text
  // would become a file name.
  const { hostname, username, password } = new URL(url);
  // A readable file that holds a database URL that refuses at once, so a slot after `--db file:` fails
  // at the flag under test and not at the lookup of the database.
  const dbFile = join(dir, "db.url");
  writeFileSync(dbFile, "postgresql://x@127.0.0.1:1/db", { mode: 0o600 });
  const keyword = `host=${hostname} user=${username} password=${password}`;
  const slots: UrlSlot[] = [
    { slot: "the command (keyword/value form)", argv: [keyword], reaches: "Unknown command." },
    { slot: "render's file (keyword/value form)", argv: ["render", keyword], reaches: READ_FAILS },
    {
      slot: "--snapshot (keyword/value form)",
      argv: ["audit", "--snapshot", keyword],
      reaches: READ_FAILS,
    },
    {
      slot: "--label (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--label", keyword],
      reaches: "The flag --label does not take a connection string.",
    },
    {
      slot: "--config (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--config", keyword],
      reaches: READ_FAILS,
    },
    {
      slot: "--rules of audit (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--rules", keyword],
      reaches: `Correct the pack in ${SHOWN}.`,
    },
    {
      slot: "--rules of rules list (keyword/value form)",
      argv: ["rules", "list", "--rules", keyword],
      reaches: `Correct the pack in ${SHOWN}.`,
    },
    {
      slot: "--ssl-ca (keyword/value form)",
      argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", keyword],
      reaches: READ_FAILS,
    },
    {
      slot: "rules explain <id> (keyword/value form)",
      argv: ["rules", "explain", keyword],
      reaches: `The rule ${SHOWN} is not in the pack.`,
    },
    {
      slot: "--db file: (keyword/value form)",
      argv: ["audit", "--db", `file:${keyword}`],
      reaches: READ_FAILS,
    },
    { slot: "the command", argv: [url], reaches: "Unknown command." },
    {
      slot: "an extra positional",
      argv: ["audit", url],
      reaches: "Unexpected argument after the command.",
    },
    { slot: "render's file", argv: ["render", url], reaches: READ_FAILS },
    { slot: "--snapshot", argv: ["audit", "--snapshot", url], reaches: READ_FAILS },
    {
      slot: "--out of audit",
      argv: ["audit", "--snapshot", snapshotFile, "--out", url],
      reaches: OUT_FAILS,
    },
    {
      slot: "--out of snapshot",
      argv: ["snapshot", "--db", `file:${dbFile}`, "--out", url],
      reaches: OUT_FAILS,
    },
    {
      slot: "--out with --force",
      argv: ["audit", "--snapshot", snapshotFile, "--out", url, "--force"],
      reaches: OUT_FAILS,
    },
    {
      slot: "--label",
      argv: ["audit", "--snapshot", snapshotFile, "--label", url],
      reaches: "The flag --label does not take a connection string.",
    },
    {
      slot: "--exposed-schemas",
      argv: ["audit", "--snapshot", snapshotFile, "--exposed-schemas", url],
      reaches: "The flag --exposed-schemas takes comma-separated schema names",
    },
    {
      slot: "--config",
      argv: ["audit", "--snapshot", snapshotFile, "--config", url],
      reaches: READ_FAILS,
    },
    {
      slot: "--rules of audit",
      argv: ["audit", "--snapshot", snapshotFile, "--rules", url],
      reaches: `Correct the pack in ${SHOWN}.`,
    },
    {
      slot: "--rules of rules list",
      argv: ["rules", "list", "--rules", url],
      reaches: `Correct the pack in ${SHOWN}.`,
    },
    {
      slot: "--ssl-ca",
      argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", url],
      reaches: READ_FAILS,
    },
    {
      slot: "rules explain <id>",
      argv: ["rules", "explain", url],
      reaches: `The rule ${SHOWN} is not in the pack.`,
    },
    { slot: "--db file:", argv: ["audit", "--db", `file:${url}`], reaches: READ_FAILS },
    {
      slot: "--format",
      argv: ["audit", "--snapshot", snapshotFile, "--format", url],
      reaches: "The flag --format takes terminal or json.",
    },
    {
      slot: "--timeout",
      argv: ["audit", "--db", `file:${dbFile}`, "--timeout", url],
      reaches: "The flag --timeout takes a number of seconds",
    },
    // A prefix in front of the URL: the whole argument is a path, which a message must not echo.
    { slot: "render's file behind a prefix", argv: ["render", `./${url}`], reaches: READ_FAILS },
    {
      slot: "--snapshot behind a prefix",
      argv: ["audit", "--snapshot", `./${url}`],
      reaches: READ_FAILS,
    },
    {
      slot: "--out of audit behind a prefix",
      argv: ["audit", "--snapshot", snapshotFile, "--out", `./${url}`],
      reaches: OUT_FAILS,
    },
    {
      slot: "--rules of audit behind a prefix",
      argv: ["audit", "--snapshot", snapshotFile, "--rules", `./${url}`],
      reaches: `Correct the pack in ${SHOWN}.`,
    },
    {
      slot: "--rules of rules list behind a prefix",
      argv: ["rules", "list", "--rules", `./${url}`],
      reaches: `Correct the pack in ${SHOWN}.`,
    },
    {
      slot: "--ssl-ca behind a prefix",
      argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", `./${url}`],
      reaches: READ_FAILS,
    },
    {
      slot: "rules explain <id> behind a prefix",
      argv: ["rules", "explain", `./${url}`],
      reaches: `The rule ${SHOWN} is not in the pack.`,
    },
    {
      slot: "--out of snapshot behind a prefix",
      argv: ["snapshot", "--db", `file:${dbFile}`, "--out", `./${url}`],
      reaches: OUT_FAILS,
    },
    {
      slot: "--db file: behind a prefix",
      argv: ["audit", "--db", `file:./${url}`],
      reaches: READ_FAILS,
    },
    {
      slot: "--config behind a prefix",
      argv: ["audit", "--snapshot", snapshotFile, "--config", `./${url}`],
      reaches: READ_FAILS,
    },
    { slot: "an unknown flag", argv: ["audit", `--${url}`], reaches: "Unknown option." },
    {
      slot: "an unknown flag with a value",
      argv: ["audit", `--other=${url}`],
      reaches: "Unknown option.",
    },
    {
      slot: "a flag the command does not take",
      argv: ["render", snapshotFile, `--db=${url}`],
      reaches: "The flag --db is not accepted by 'render'.",
    },
  ];
  return slots;
}

/** Every form a connection string, its user and its password could take in an output. */
export function urlForms(url: string): string[] {
  const { username, password } = new URL(url);
  return [url, encodeURIComponent(url), username, password, encodeURIComponent(password)].filter(
    (form) => form !== "",
  );
}
