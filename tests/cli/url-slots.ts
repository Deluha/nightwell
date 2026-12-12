import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTION_STRING_PLACEHOLDER } from "../../src/cli/files.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { completeSnapshot, tempDir } from "./harness.ts";

const SHOWN = CONNECTION_STRING_PLACEHOLDER;
const OUT_FAILS = `The output file ${SHOWN} cannot be created.`;

// What standard error shows when the flag under test is reached, by slot name. Slots that are not
// listed have no stable fragment.
const REACHES: [RegExp, string][] = [
  [/^--out /, OUT_FAILS],
  [
    /^(render's file|--snapshot|--config|--ssl-ca|--db file:)( |$)/,
    `The file ${SHOWN} cannot be read.`,
  ],
  [/^--rules /, `Correct the pack in ${SHOWN}.`],
  [/^rules explain /, `The rule ${SHOWN} is not in the pack.`],
  [/^--label /, "The flag --label does not take a connection string."],
];

export interface UrlSlot {
  slot: string;
  argv: string[];
  /** A fragment of standard error that proves the flag under test was reached. */
  reaches?: string;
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
      argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", keyword],
    },
    { slot: "rules explain <id> (keyword/value form)", argv: ["rules", "explain", keyword] },
    { slot: "--db file: (keyword/value form)", argv: ["audit", "--db", `file:${keyword}`] },
    { slot: "the command", argv: [url] },
    { slot: "an extra positional", argv: ["audit", url] },
    { slot: "render's file", argv: ["render", url] },
    { slot: "--snapshot", argv: ["audit", "--snapshot", url] },
    { slot: "--out of audit", argv: ["audit", "--snapshot", snapshotFile, "--out", url] },
    { slot: "--out of snapshot", argv: ["snapshot", "--db", `file:${dbFile}`, "--out", url] },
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
    { slot: "--ssl-ca", argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", url] },
    { slot: "rules explain <id>", argv: ["rules", "explain", url] },
    { slot: "--db file:", argv: ["audit", "--db", `file:${url}`] },
    { slot: "--format", argv: ["audit", "--snapshot", snapshotFile, "--format", url] },
    { slot: "--timeout", argv: ["audit", "--db", `file:${dbFile}`, "--timeout", url] },
    // A prefix in front of the URL: the whole argument is a path, which a message must not echo.
    { slot: "render's file behind a prefix", argv: ["render", `./${url}`] },
    { slot: "--snapshot behind a prefix", argv: ["audit", "--snapshot", `./${url}`] },
    {
      slot: "--out of audit behind a prefix",
      argv: ["audit", "--snapshot", snapshotFile, "--out", `./${url}`],
    },
    {
      slot: "--rules of audit behind a prefix",
      argv: ["audit", "--snapshot", snapshotFile, "--rules", `./${url}`],
    },
    {
      slot: "--rules of rules list behind a prefix",
      argv: ["rules", "list", "--rules", `./${url}`],
    },
    {
      slot: "--ssl-ca behind a prefix",
      argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", `./${url}`],
    },
    { slot: "rules explain <id> behind a prefix", argv: ["rules", "explain", `./${url}`] },
    {
      slot: "--out of snapshot behind a prefix",
      argv: ["snapshot", "--db", `file:${dbFile}`, "--out", `./${url}`],
    },
    { slot: "--db file: behind a prefix", argv: ["audit", "--db", `file:./${url}`] },
    {
      slot: "--config behind a prefix",
      argv: ["audit", "--snapshot", snapshotFile, "--config", `./${url}`],
    },
    { slot: "an unknown flag", argv: ["audit", `--${url}`] },
    { slot: "an unknown flag with a value", argv: ["audit", `--other=${url}`] },
    { slot: "a flag the command does not take", argv: ["render", snapshotFile, `--db=${url}`] },
  ];
  return slots.map((entry) => {
    const reaches = REACHES.find(([pattern]) => pattern.test(entry.slot))?.[1];
    return reaches === undefined ? entry : { ...entry, reaches };
  });
}

/** Every form a connection string, its user and its password could take in an output. */
export function urlForms(url: string): string[] {
  const { username, password } = new URL(url);
  return [url, encodeURIComponent(url), username, password, encodeURIComponent(password)].filter(
    (form) => form !== "",
  );
}
