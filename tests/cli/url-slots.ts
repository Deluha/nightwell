import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { UNKNOWN_COMMAND, UNKNOWN_OPTION } from "../../src/cli/args.ts";
import { CONNECTION_STRING_PLACEHOLDER } from "../../src/cli/files.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { completeSnapshot, tempDir } from "./harness.ts";

const SHOWN = CONNECTION_STRING_PLACEHOLDER;
const OUT_FAILS = `The output file ${SHOWN} cannot be created.`;
const READ_FAILS = `The file ${SHOWN} cannot be read.`;
const PACK_FAILS = `Correct the pack in ${SHOWN}.`;
const RULE_MISSING = `The rule ${SHOWN} is not in the pack.`;
const LABEL_REFUSED = "The flag --label does not take a connection string.";

export interface UrlSlot {
  slot: string;
  argv: string[];
  /** What the run needs of the environment: none of it, unless it starts a program. */
  env?: Record<string, string>;
  /** A fragment of standard error that proves the argument under test was reached. */
  reaches: string;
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
  // A repository, so a slot of --trusted-ref gets as far as git.
  const tree = tempDir();
  // Without the GIT_DIR that a hook run in a linked worktree inherits: it would name the repository
  // to initialise in place of `tree`.
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
  execFileSync("git", ["init", "-q", tree], { env });
  const git = { PATH: process.env["PATH"] ?? "", HOME: tree };
  const keyword = `host=${hostname} user=${username} password=${password}`;
  const slots: UrlSlot[] = [
    { slot: "the command (keyword/value form)", argv: [keyword], reaches: UNKNOWN_COMMAND },
    { slot: "render's file (keyword/value form)", argv: ["render", keyword], reaches: READ_FAILS },
    {
      slot: "--snapshot (keyword/value form)",
      argv: ["audit", "--snapshot", keyword],
      reaches: READ_FAILS,
    },
    {
      slot: "--label (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--label", keyword],
      reaches: LABEL_REFUSED,
    },
    {
      slot: "--config (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--config", keyword],
      reaches: READ_FAILS,
    },
    {
      slot: "--rules of audit (keyword/value form)",
      argv: ["audit", "--snapshot", snapshotFile, "--rules", keyword],
      reaches: PACK_FAILS,
    },
    {
      slot: "--rules of rules list (keyword/value form)",
      argv: ["rules", "list", "--rules", keyword],
      reaches: PACK_FAILS,
    },
    {
      slot: "--ssl-ca (keyword/value form)",
      argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", keyword],
      reaches: READ_FAILS,
    },
    {
      slot: "rules explain <id> (keyword/value form)",
      argv: ["rules", "explain", keyword],
      reaches: RULE_MISSING,
    },
    {
      slot: "--db file: (keyword/value form)",
      argv: ["audit", "--db", `file:${keyword}`],
      reaches: READ_FAILS,
    },
    { slot: "the command", argv: [url], reaches: UNKNOWN_COMMAND },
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
      reaches: LABEL_REFUSED,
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
      reaches: PACK_FAILS,
    },
    {
      slot: "--rules of rules list",
      argv: ["rules", "list", "--rules", url],
      reaches: PACK_FAILS,
    },
    {
      slot: "--ssl-ca",
      argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", url],
      reaches: READ_FAILS,
    },
    {
      slot: "rules explain <id>",
      argv: ["rules", "explain", url],
      reaches: RULE_MISSING,
    },
    { slot: "--db file:", argv: ["audit", "--db", `file:${url}`], reaches: READ_FAILS },
    {
      slot: "--format",
      argv: ["audit", "--snapshot", snapshotFile, "--format", url],
      reaches: "The flag --format takes terminal, json, markdown, html or sarif.",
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
      reaches: PACK_FAILS,
    },
    {
      slot: "--rules of rules list behind a prefix",
      argv: ["rules", "list", "--rules", `./${url}`],
      reaches: PACK_FAILS,
    },
    {
      slot: "--ssl-ca behind a prefix",
      argv: ["audit", "--db", `file:${dbFile}`, "--ssl-ca", `./${url}`],
      reaches: READ_FAILS,
    },
    {
      slot: "rules explain <id> behind a prefix",
      argv: ["rules", "explain", `./${url}`],
      reaches: RULE_MISSING,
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
    { slot: "check --baseline", argv: ["check", tree, "--baseline", url], reaches: READ_FAILS },
    {
      slot: "check --config",
      argv: ["check", tree, "--update-baseline", "--config", url],
      reaches: READ_FAILS,
    },
    {
      slot: "check --trusted-ref",
      argv: ["check", tree, "--trusted-ref", url],
      env: git,
      reaches: "names no commit of this repository.",
    },
    {
      slot: "check --baseline with --trusted-ref",
      argv: ["check", tree, "--trusted-ref", "HEAD", "--baseline", url],
      env: git,
      reaches: READ_FAILS,
    },
    { slot: "an unknown flag", argv: ["audit", `--${url}`], reaches: UNKNOWN_OPTION },
    {
      slot: "an unknown flag with a value",
      argv: ["audit", `--other=${url}`],
      reaches: UNKNOWN_OPTION,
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
