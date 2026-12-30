import { DEADLINE_DEFAULT_MS } from "../collect/statements.ts";
import { DATABASE_VARIABLE } from "../model/report.ts";
import { COMMAND_FLAGS, COMMANDS, type Command } from "./args.ts";
import { DEFAULT_DB_SOURCE } from "./db-source.ts";
import { EXIT_GAPS, EXIT_GATE, EXIT_OK, EXIT_RUNTIME, EXIT_USAGE } from "./exit.ts";

interface FlagHelp {
  usage: string;
  text: readonly string[];
}

/** One description per flag, whichever command shows it. */
const FLAGS: Readonly<Record<string, FlagHelp>> = {
  db: {
    usage: "--db <source>",
    text: [
      `Where the connection string comes from (default ${DEFAULT_DB_SOURCE}):`,
      "env:NAME, file:PATH (owner-only), or - for standard input",
    ],
  },
  snapshot: { usage: "--snapshot <file>", text: ["Read a snapshot instead of connecting"] },
  "ssl-ca": {
    usage: "--ssl-ca <file>",
    text: [
      "A PEM file with the certificate authority to trust for the database, instead of the default roots",
    ],
  },
  "tls-no-verify": {
    usage: "--tls-no-verify",
    text: ["Do not verify the database's TLS certificate; refused for hosted platform hosts"],
  },
  "exposed-schemas": { usage: "--exposed-schemas <a,b>", text: ["The schemas the API exposes"] },
  label: { usage: "--label <text>", text: ["A label for the report"] },
  config: {
    usage: "--config <file>",
    text: [
      "Read this configuration file; the default is nightwell.config.json, searched",
      "upward from the working directory to the repository root;",
      "for plan <directory> the search starts at that directory, and so for check",
    ],
  },
  rules: {
    usage: "--rules <dir>",
    text: [
      "Add the detection rules of an external pack: a directory with a manifest.yaml and",
      "the rule files it lists",
    ],
  },
  timeout: {
    usage: "--timeout <seconds>",
    text: [`Whole-scan deadline (default ${DEADLINE_DEFAULT_MS / 1000})`],
  },
  "allow-gaps": {
    usage: "--allow-gaps",
    text: [`Do not exit ${EXIT_GAPS} for incomplete coverage`],
  },
  "no-inline-suppressions": {
    usage: "--no-inline-suppressions",
    text: ["Ignore the inline directives of the code; every finding they name is listed"],
  },
  pseudonymize: {
    usage: "--pseudonymize",
    text: [
      "Replace every name you chose (schemas, tables, roles, functions) by a pseudonym, so",
      "the snapshot can be shared; names a rule or the platform uses stay",
    ],
  },
  "no-bypass-role": {
    usage: "--no-bypass-role",
    text: [
      "Write for services that allow no role bypassing row security: explicit per-table",
      "policies instead",
    ],
  },
  "no-shims": { usage: "--no-shims", text: ["Plan without interim shims"] },
  baseline: {
    usage: "--baseline <file>",
    text: [
      "The gate baseline; the default is nightwell.baseline.json in the scanned",
      "directory: [directory], else the working directory",
    ],
  },
  "fail-on": {
    usage: "--fail-on <severity>",
    text: [
      "The least severity that fails: portable, needs-replacement or needs-redesign;",
      "the default is gate.fail_on of the configuration file, else needs-replacement",
    ],
  },
  "trusted-ref": {
    usage: "--trusted-ref <ref>",
    text: [
      "Take the configuration and the baseline from this commit, branch or tag with git, and",
      "fail on what the scanned head changes of the gate, newly leaves unread or adds as a",
      "coverage gap",
    ],
  },
  "update-baseline": {
    usage: "--update-baseline",
    text: ["Write the baseline from this scan and print what changed"],
  },
  format: {
    usage: "--format <form>",
    text: [
      "terminal or json (audit, render: also markdown, html or sarif; plan: also markdown;",
      "check: also sarif or annotations); the default is terminal on a terminal when --out",
      "is not given, else json (plan, check: terminal)",
    ],
  },
  out: {
    usage: "--out <file>",
    text: [
      "Write to a file, mode 600, instead of standard output; an existing file is",
      "never overwritten without --force (shims: a directory)",
    ],
  },
  force: {
    usage: "--force",
    text: ["Replace an existing --out file; a symbolic link is never replaced"],
  },
  quiet: { usage: "--quiet", text: ["Print nothing on standard error except errors"] },
  verbose: {
    usage: "--verbose",
    text: ["Print progress on standard error and list every subject in the summary"],
  },
  color: {
    usage: "--color",
    text: [
      "Colour the terminal summary; the default is a terminal without NO_COLOR or",
      "TERM=dumb, or FORCE_COLOR",
    ],
  },
  "no-color": {
    usage: "--no-color",
    text: ["Never colour; the last of --color and --no-color wins"],
  },
};

const LISTING_FORMAT_HELP: FlagHelp = {
  usage: "--format <form>",
  text: ["terminal or json; the default is terminal on a terminal, else json"],
};

const REPORT_VERBOSE_HELP: FlagHelp = {
  usage: "--verbose",
  text: ["Print progress on standard error and list every subject (terminal and markdown)"],
};

/** Where a command's own help says something else about a flag. */
const COMMAND_FLAG_HELP: Partial<Record<Command, Readonly<Record<string, FlagHelp>>>> = {
  plan: {
    format: {
      usage: "--format <form>",
      text: ["terminal (the default), json (the whole report) or markdown (a checklist)"],
    },
    verbose: {
      usage: "--verbose",
      text: ["Print progress on standard error and list every finding in the plan"],
    },
  },
  audit: { verbose: REPORT_VERBOSE_HELP },
  check: {
    format: {
      usage: "--format <form>",
      text: ["terminal (the default), json, sarif or annotations (workflow commands of CI)"],
    },
    verbose: {
      usage: "--verbose",
      text: ["Print progress on standard error and list every finding of each class"],
    },
  },
  render: { verbose: REPORT_VERBOSE_HELP },
  rules: { format: LISTING_FORMAT_HELP },
  reads: { format: LISTING_FORMAT_HELP },
  shims: {
    out: {
      usage: "--out <dir>",
      text: [
        "Write the files into this directory, mode 600; a missing directory is created,",
        "an existing file is never overwritten without --force",
      ],
    },
    force: {
      usage: "--force",
      text: ["Replace existing files in the --out directory; a symbolic link is never replaced"],
    },
  },
};

const GLOBAL_FLAG_ORDER = Object.keys(FLAGS);
const USAGE_WIDTH = 25;

const SUMMARY: Readonly<Record<Command, string>> = {
  audit: "Scan a database or snapshot and the working directory's code",
  plan: "Scan as audit does and print the migration plan alone",
  check: "Scan as audit does and fail on a tie the gate baseline does not record",
  snapshot: "Scan a database and write the redacted catalog snapshot",
  render: "Write a saved JSON report in another form, without scanning",
  shims: "Write the compatibility shims one database needs, without applying them",
  rules: "List the rules, or explain one",
  reads: "List every relation, column and function a scan may read",
};

const USAGE: Readonly<Record<Command, string>> = {
  audit: "nightwell audit [options]",
  plan: "nightwell plan [directory] [options]",
  check: "nightwell check [directory] [options]",
  snapshot: "nightwell snapshot --out <file> [options]",
  render: "nightwell render <report.json> [options]",
  shims: "nightwell shims --out <dir> [options]",
  rules: "nightwell rules list [options]\n       nightwell rules explain <id> [options]",
  reads: "nightwell reads [options]",
};

const EXAMPLES: Readonly<Record<Command, readonly (readonly [string, string])[]>> = {
  audit: [
    [
      "nightwell audit",
      `Scan the database in ${DATABASE_VARIABLE}; when it is not set, report without one`,
    ],
    [
      'nightwell audit --db file:db.url --label "before the move" --out report.json',
      "Read the connection string from an owner-only file and write the report",
    ],
    [
      "nightwell audit --snapshot catalog.json --exposed-schemas public",
      "Analyse a snapshot without connecting",
    ],
  ],
  plan: [
    [
      "nightwell plan",
      "Print the steps of the migration plan for the working directory and database",
    ],
    [
      "nightwell plan --snapshot catalog.json --format markdown --out plan.md",
      "Write the plan of a snapshot as a checklist",
    ],
  ],
  check: [
    ["nightwell check --update-baseline", "Record the ties the project has now"],
    ["nightwell check", "Fail when a tie appears that the baseline does not record"],
    [
      "nightwell check --fail-on needs-redesign --format json --out check.json",
      "Fail on the harder ties alone and write the comparison as JSON",
    ],
  ],
  snapshot: [
    [
      "nightwell snapshot --db - --out catalog.json",
      "Read the connection string from standard input and write the snapshot",
    ],
    ["nightwell snapshot --out catalog.json --force", "Replace an existing snapshot file"],
  ],
  render: [
    ["nightwell render report.json", "Print the summary of a saved report"],
    [
      "nightwell render report.json --format json --out copy.json",
      "Write the saved report as JSON to a new file",
    ],
  ],
  shims: [
    [
      "nightwell shims --out shims",
      `Write the shims for the database in ${DATABASE_VARIABLE} into the directory shims`,
    ],
    [
      "nightwell shims --snapshot catalog.json --no-bypass-role --out shims",
      "Write them from a snapshot, for services that allow no bypass role",
    ],
  ],
  rules: [
    ["nightwell rules list", "List every rule with its severity and tie kind"],
    ["nightwell rules explain db.vault.secret", "Print one rule's text and sources"],
    ["nightwell rules list --rules ./my-pack --format json", "Include an external pack"],
  ],
  reads: [["nightwell reads --format json", "List what the collector may read, as JSON"]],
};

/** What a command's own help says below its options. */
const NOTES: Partial<Record<Command, readonly string[]>> = {
  audit: [
    `audit scans no database when ${DATABASE_VARIABLE} is not set and none of`,
    "--db, --snapshot, --ssl-ca, --tls-no-verify, --exposed-schemas is given.",
  ],
  plan: [
    "plan scans what audit scans, with the same configuration file; the file's format is not",
    "applied. [directory] is the directory whose code and configuration are read; the default is",
    "the working directory. Nightwell recommends no destination.",
  ],
  check: [
    "check scans what audit scans, with the same configuration file; the file's format is not",
    "applied. It compares findings with the baseline by id. [directory] is the directory whose",
    "code and configuration are read; the default is the working directory. Commit the baseline:",
    "it holds ids, rule ids, the names of the exposed schemas and the paths of the tracked",
    "files that are not read, and no name of an object a finding is about.",
    "With --trusted-ref the workflow itself, its flags and the version of this tool must not",
    "come from the head.",
  ],
  shims: [
    "shims scans no code and reads no configuration file. It applies nothing: review the",
    "files, then apply the .apply.sql files in the order of their numbers.",
    "A function body held as text records no dependency, so what only such a body reads",
    "selects no shim and gets no column in the stand-in user table.",
  ],
};

function flagLines(flags: readonly string[], scoped: boolean, own?: Command): string[] {
  return flags.flatMap((flag) => {
    const help = (own === undefined ? undefined : COMMAND_FLAG_HELP[own]?.[flag]) ?? FLAGS[flag];
    if (help === undefined) return [];
    const takers = COMMANDS.filter((command) => COMMAND_FLAGS[command].includes(flag));
    const scope = scoped && takers.length < COMMANDS.length ? ` (${takers.join(", ")} only)` : "";
    const text = help.text.map((line, index) =>
      index === help.text.length - 1 ? `${line}${scope}` : line,
    );
    return text.map((line, index) =>
      `  ${(index === 0 ? help.usage : "").padEnd(USAGE_WIDTH)}${line}`.trimEnd(),
    );
  });
}

const HELP_FLAG = `  ${"-h, --help".padEnd(USAGE_WIDTH)}Show this help`;
const VERSION_FLAG = `  ${"-V, --version".padEnd(USAGE_WIDTH)}Show the version`;

const DONE: Readonly<Record<"overall" | "check" | "other", string>> = {
  overall: "Done, whatever the findings; check: no tie that fails",
  check: "Done: no tie that fails, or --update-baseline wrote the baseline",
  other: "Done, whatever the findings",
};
const GATE_EXIT = `
  ${EXIT_GATE}  check: a tie at or above the threshold that is new or rose to it; with --trusted-ref,
     also a change to the gate, an added coverage gap, a newly skipped file or a tie of a pack
     the ref does not have`;

const exitCodes = (scope: keyof typeof DONE): string => `Exit codes:
  ${EXIT_OK}  ${DONE[scope]}${scope === "other" ? "" : GATE_EXIT}
  ${EXIT_USAGE}  Usage or configuration error
  ${EXIT_RUNTIME}  Connection or runtime error
  ${EXIT_GAPS}  Coverage is incomplete, unless --allow-gaps`;

function examples(commands: readonly Command[]): string {
  const lines = commands.flatMap((command) =>
    EXAMPLES[command].flatMap(([line, note]) => [`  ${line}`, `      ${note}`]),
  );
  return ["Examples:", ...lines].join("\n");
}

/** The help for one command, or the global help when no command is given. */
export function helpFor(command: Command | null): string {
  if (command === null) {
    return [
      "Usage: nightwell <command> [options]",
      "",
      "Audits a Supabase project and reports its ties to the Supabase platform.",
      "",
      "Commands:",
      ...COMMANDS.map((name) => `  ${name.padEnd(10)} ${SUMMARY[name]}`),
      "",
      "Options:",
      ...flagLines(GLOBAL_FLAG_ORDER, true),
      HELP_FLAG,
      VERSION_FLAG,
      "",
      "A command's own options: nightwell <command> --help",
      "",
      exitCodes("overall"),
      "",
      examples(COMMANDS),
      "",
    ].join("\n");
  }
  const note = NOTES[command];
  return [
    `Usage: ${USAGE[command]}`,
    "",
    `${SUMMARY[command]}.`,
    "",
    "Options:",
    ...flagLines(COMMAND_FLAGS[command], false, command),
    HELP_FLAG,
    "",
    ...(note === undefined ? [] : [...note, ""]),
    exitCodes(command === "check" ? "check" : "other"),
    "",
    examples([command]),
    "",
  ].join("\n");
}
