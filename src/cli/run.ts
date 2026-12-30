import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { loadReadList } from "../collect/queries.ts";
import { scanProject } from "../codescan/scan.ts";
import { cancelled } from "../codescan/walk.ts";
import { DEADLINE_DEFAULT_MS } from "../collect/statements.ts";
import * as publicApi from "../index.ts";
import { canonicalJson } from "../model/canonical.ts";
import { MAX_DOCUMENT_BYTES } from "../model/parse.ts";
import {
  ConfigurationError,
  DEADLINE_PASSED,
  DeadlineError,
  InputFormatError,
  NightwellError,
  UsageError,
} from "../model/errors.ts";
import { literalPatterns, type DirectiveNote } from "../engine/code.ts";
import { loadCodePack } from "../engine/pack.ts";
import { scannedReport } from "../engine/scanned.ts";
import { keepFromPack, pseudonymize } from "../engine/pseudonymize.ts";
import { postureWarning } from "../model/posture.ts";
import type { AuditReport } from "../model/report.ts";
import type { RulePack } from "../model/rule.ts";
import type { CatalogSnapshot, RolePosture } from "../model/snapshot.ts";
import { encodeForTerminal } from "../report/encode.ts";
import { renderPlanMarkdown } from "../report/plan-markdown.ts";
import { renderPlanTerminal } from "../report/plan-terminal.ts";
import { explainRule, listReads, listRules, renderListing } from "../report/listings.ts";
import { loadShims } from "../shims/load.ts";
import { selectShims } from "../shims/select.ts";
import { planShims, possibleNames, SCRIPT_FILE } from "../shims/write-plan.ts";
import { toolVersion } from "../tool-version.ts";
import { parseArguments, type Arguments } from "./args.ts";
import { assertKnownRules } from "../model/config.ts";
import { configWarnings, ConfigFileError, loadConfig, today, withConfig } from "./config.ts";
import { databaseRequested, DEFAULT_DB_SOURCE, resolveDatabase } from "./db-source.ts";
import { exitCodeFor, exitCodeForCoverage, EXIT_OK } from "./exit.ts";
import {
  checkOutput,
  checkOutputDirectory,
  quote,
  readRegularFile,
  writeOutput,
  writeOutputDirectory,
} from "./files.ts";
import { helpFor } from "./help.ts";
import type { Io } from "./io.ts";
import { chooseFormat, chooseListingFormat, renderOptions } from "./output.ts";

export type Api = Pick<
  typeof publicApi,
  | "analyze"
  | "collectSnapshot"
  | "loadRulePack"
  | "parseConfig"
  | "parseReport"
  | "parseSnapshot"
  | "render"
>;

const FORMAT_HINT = "Check the file, or make a new snapshot with 'nightwell snapshot'.";
const UNEXPECTED =
  "An unexpected error stopped the run. Run it again; if it repeats, report it without attaching a snapshot or a report.";
const MAX_CA_BYTES = 1024 * 1024;
const TLS_OFF_WARNING =
  "nightwell: warning: TLS certificate verification is off; the connection can be intercepted.\n";
const NOT_A_CERTIFICATE =
  "The file given to --ssl-ca holds no PEM certificate; give the certificate authority's certificate file.";
const PEM_CERTIFICATE = "-----BEGIN CERTIFICATE-----";
const HELP_HINT = "Run 'nightwell --help' for usage.";

type Warn = (posture?: RolePosture) => void;

/** The lines of an error's report: the first is the message, any others are its problems. */
function lines(error: unknown): string[] {
  if (error instanceof InputFormatError) {
    const hint = error instanceof ConfigFileError ? "" : ` ${FORMAT_HINT}`;
    return [`${error.message}${hint}`, ...error.problems.map((problem) => `  ${problem}`)];
  }
  // Library errors carry fixed wording; anything else is replaced by one.
  return [error instanceof NightwellError ? error.message : UNEXPECTED];
}

/**
 * `warn` prints the weaker-scan warnings; it is called once the scan is known to have been tried, with
 * the connecting role's posture when the scan produced a snapshot.
 */
async function collect(args: Arguments, io: Io, api: Api, warn: Warn) {
  const connectionString = await resolveDatabase(args.db ?? DEFAULT_DB_SOURCE, io);
  const ca =
    args.sslCa === undefined
      ? undefined
      : readRegularFile(args.sslCa, { maxBytes: MAX_CA_BYTES, ownerOnly: false });
  if (ca !== undefined && !ca.includes(PEM_CERTIFICATE))
    throw new ConfigurationError(NOT_A_CERTIFICATE);
  if (args.verbose) io.err("nightwell: opening the database connection\n");
  let snapshot;
  try {
    snapshot = await api.collectSnapshot({
      connectionString,
      ...(args.timeoutMs === undefined ? {} : { deadlineMs: args.timeoutMs }),
      ...(io.signal === undefined ? {} : { signal: io.signal }),
      ...(ca === undefined && !args.tlsNoVerify
        ? {}
        : {
            tls: {
              ...(ca === undefined ? {} : { ca }),
              ...(args.tlsNoVerify ? { verify: false } : {}),
            },
          }),
    });
  } catch (error) {
    // A configuration error is a refusal made before any connection: there is nothing to warn about.
    if (!(error instanceof ConfigurationError)) warn();
    throw error;
  }
  warn(snapshot.header.connecting_role);
  if (args.verbose) {
    io.err(`nightwell: ran ${snapshot.coverage.length} queries\n`);
    for (const entry of snapshot.coverage) {
      const line = `${entry.query}: ${entry.rows} rows, ${entry.status}`;
      io.err(`  ${encodeForTerminal(line)}\n`);
    }
  }
  return snapshot;
}

/** The snapshot `--snapshot` names, with the weaker-scan warning it asks for. */
function readSnapshot(path: string, api: Api, warn: Warn): CatalogSnapshot {
  const text = readRegularFile(path, { maxBytes: MAX_DOCUMENT_BYTES, ownerOnly: false });
  const snapshot = api.parseSnapshot(text);
  warn(snapshot.header.connecting_role);
  return snapshot;
}

function emit(text: string, args: Arguments, io: Io): void {
  if (args.out === undefined) {
    io.out(text);
  } else {
    writeOutput(args.out, text, args.force);
    io.err(`nightwell: wrote ${quote(args.out)}\n`);
  }
}

/** Writes what was made of a report and returns the exit code its coverage asks for. */
function finish(text: string, report: AuditReport, args: Arguments, io: Io): number {
  emit(text, args, io);
  const incomplete = Object.values(report.inputs).includes("incomplete");
  if (incomplete) {
    io.err(
      "nightwell: coverage is incomplete; the report lists each gap. Use --allow-gaps to accept it.\n",
    );
  }
  return exitCodeForCoverage(incomplete, args.allowGaps);
}

/** Prints the report in the chosen form. */
function present(report: AuditReport, args: Arguments, io: Io, api: Api): number {
  const text = api.render(report, chooseFormat(args, io), renderOptions(args, io));
  return finish(text, report, args, io);
}

const NOT_A_DIRECTORY =
  "The directory given to 'plan' cannot be read as a directory. Check the path and its permissions.";
const EMPTY_DIRECTORY =
  "The directory given to 'plan' is empty. Name one, or leave the argument out to use the working directory.";

/** The directory `plan` names, refused before any scan when it is none. */
function scannedDirectory(given: Arguments, io: Io): string {
  const cwd = resolve(io.cwd ?? process.cwd());
  if (given.directory === undefined) return cwd;
  if (given.directory === "") throw new UsageError(EMPTY_DIRECTORY);
  const directory = resolve(cwd, given.directory);
  try {
    if (statSync(directory).isDirectory()) return directory;
  } catch {
    // The argument is not echoed: it may be a connection string put in the wrong place (R9).
  }
  throw new UsageError(NOT_A_DIRECTORY);
}

/** The built-in pack, with the external pack `--rules` names when it is given. */
function loadPack(args: Arguments, io: Io, api: Api): RulePack {
  if (args.rules === undefined) return api.loadRulePack();
  try {
    return api.loadRulePack({ external: resolve(io.cwd ?? process.cwd(), args.rules) });
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    throw new ConfigFileError(
      `${error.message} Correct the pack in ${quote(args.rules)}.`,
      error.file,
      error.problems,
    );
  }
}

const DIRECTIVE_PROBLEM: Record<DirectiveNote["why"], string> = {
  "no-reason": "has no reason that can be shown, so it suppresses nothing",
  "unknown-rule": "does not name rule ids of the pack, so it suppresses nothing",
  unused: "matches no finding",
};
const MAX_DIRECTIVE_WARNINGS = 100;

function directiveWarnings(notes: readonly DirectiveNote[], ignored: number): string[] {
  const lines = notes.slice(0, MAX_DIRECTIVE_WARNINGS).map(({ file, line, why }) => {
    const where = encodeForTerminal(`${file}:${line}`);
    return `nightwell: warning: the inline directive at ${where} ${DIRECTIVE_PROBLEM[why]}.\n`;
  });
  const rest = notes.length - lines.length;
  if (rest > 0) lines.push(`nightwell: warning: ${rest} more inline directives are like these.\n`);
  if (ignored > 0) {
    lines.push(`nightwell: ${ignored} inline directives ignored (--no-inline-suppressions).\n`);
  }
  return lines;
}

/** The one path of `audit` and `plan`: the report, and the arguments with the configuration's. */
async function auditReport(given: Arguments, io: Io, api: Api, warn: Warn) {
  if (given.out !== undefined) checkOutput(given.out, given.force);
  const deadline = performance.now() + (given.timeoutMs ?? DEADLINE_DEFAULT_MS);
  // The file is read and checked before any scan, so a mistake in it costs no connection.
  const pack = loadPack(given, io, api);
  const { code } = loadCodePack();
  const root = scannedDirectory(given, io);
  const loaded = loadConfig(given, io, api.parseConfig, code.key_shapes, root);
  if (loaded !== null)
    assertKnownRules(
      loaded.config,
      pack.rules.map((rule) => rule.id),
    );
  const args = loaded === null ? given : withConfig(given, loaded.config);
  const day = today(io);
  let snapshot = null;
  if (args.snapshot !== undefined) {
    snapshot = readSnapshot(args.snapshot, api, warn);
  } else if (databaseRequested(given, io.env)) {
    snapshot = await collect(args, io, api, warn);
  }
  // One deadline for the database, the file scan and the matching together.
  const check = (): void => {
    cancelled(io.signal);
    if (performance.now() >= deadline) throw new DeadlineError(DEADLINE_PASSED);
  };
  // Before the analysis: the project's configuration says some of what it needs.
  const scan = await scanProject({
    root,
    pack: code,
    patterns: literalPatterns(pack),
    ignore: loaded?.config.ignore ?? [],
    configDirectory: loaded === null ? undefined : dirname(resolve(root, loaded.path)),
    signal: io.signal,
    check,
  });
  const { report, notes, ignored } = await scannedReport(snapshot, pack, code, scan, {
    label: args.label,
    ...(args.exposedSchemas === undefined
      ? {}
      : {
          exposedSchemas: args.exposedSchemas,
          exposedSchemasSource:
            given.exposedSchemas === undefined ? ("config" as const) : ("flag" as const),
        }),
    ...(loaded === null ? {} : { config: { ...loaded, today: day } }),
    inline: !args.noInlineSuppressions,
    shims: !args.noShims,
    check,
    analyze: api.analyze,
    analysed: (analysis) => {
      if (args.verbose && snapshot !== null) {
        io.err(`nightwell: analysis done, ${analysis.findings.length} findings\n`);
      }
      if (args.verbose && scan.code !== null) {
        const { parsed, failed, skipped } = scan.code.files;
        io.err(
          `nightwell: code scan done, ${parsed} files parsed, ${failed} failed, ${skipped} skipped\n`,
        );
      }
    },
  });
  if (loaded !== null) {
    const databaseRead = snapshot !== null;
    const configScanned = report.inputs["project-config"] === "scanned";
    const warnings = configWarnings(
      loaded.config,
      report.findings,
      day,
      databaseRead,
      configScanned,
    );
    for (const line of warnings) {
      io.err(line);
    }
  }
  for (const line of directiveWarnings(notes, ignored)) io.err(line);
  return { report, args };
}

async function auditCommand(given: Arguments, io: Io, api: Api, warn: Warn): Promise<number> {
  const { report, args } = await auditReport(given, io, api, warn);
  return present(report, args, io, api);
}

async function planCommand(given: Arguments, io: Io, api: Api, warn: Warn): Promise<number> {
  const { report, args } = await auditReport(given, io, api, warn);
  const { plan } = report;
  // Every report of a scan carries a plan.
  if (plan === undefined) throw new Error("no plan");
  // The configuration's `format` is that of `audit`'s report: it does not choose the plan's form.
  const format = given.planFormat ?? "terminal";
  const text =
    format === "json"
      ? api.render(report, "json")
      : format === "markdown"
        ? renderPlanMarkdown(report, plan, renderOptions(args, io))
        : renderPlanTerminal(report, plan, renderOptions(args, io));
  return finish(text, report, args, io);
}

async function snapshotCommand(args: Arguments, io: Io, api: Api, warn: Warn): Promise<number> {
  const out = args.out ?? "";
  checkOutput(out, args.force);
  const collected = await collect(args, io, api, warn);
  // The key lives only for this call: nothing stores it, so no pseudonym can be reversed afterwards.
  const taken = args.pseudonymize
    ? pseudonymize(collected, keepFromPack(api.loadRulePack()), randomBytes(32))
    : collected;
  emit(canonicalJson(taken), args, io);
  const incomplete = taken.coverage.some((entry) => entry.status !== "complete");
  if (incomplete) {
    io.err(
      "nightwell: coverage is incomplete; the snapshot lists each gap. Use --allow-gaps to accept it.\n",
    );
  }
  return exitCodeForCoverage(incomplete, args.allowGaps);
}

/** What selection cannot see, said whatever was selected. */
const BODY_LIMIT =
  "nightwell: a function body held as text records no dependency, so a table or column that only such a body reads selects no shim and gets no column in the stand-in user table. Check those bodies yourself.\n";

const MAYBE_PLATFORM =
  " (the platform inventory differs from this database, so the table may be the platform's)";

async function shimsCommand(args: Arguments, io: Io, api: Api, warn: Warn): Promise<number> {
  const given = args.out ?? "";
  const out = resolve(io.cwd ?? process.cwd(), given);
  const set = loadShims();
  checkOutputDirectory(out, possibleNames(set), args.force);
  const pack = loadPack(args, io, api);
  const snapshot =
    args.snapshot === undefined
      ? await collect(args, io, api, warn)
      : readSnapshot(args.snapshot, api, warn);
  const report = api.analyze(snapshot, pack);
  const incomplete = report.inputs.database === "incomplete";
  const selection = selectShims(set, snapshot, report, {
    noBypassRole: args.noBypassRole,
    managedSchemas: pack.manifest.platform.managed_schemas,
  });
  const plan = planShims(set, selection, {
    version: toolVersion(),
    coverageComplete: !incomplete,
  });
  writeOutputDirectory(out, plan.files, (name) => SCRIPT_FILE.test(name), args.force);

  io.err(`nightwell: wrote ${plan.files.length} files to ${quote(given)}\n`);
  for (const { name, reason } of plan.output.omitted.columns) {
    io.err(`nightwell: left out the column ${quote(name)}: ${reason}\n`);
  }
  const unsure = report.platform?.inventory === "differs" ? MAYBE_PLATFORM : "";
  for (const { schema, table, constraint, reason } of plan.output.omitted.keys) {
    const key = quote(`${schema}.${table}.${constraint}`);
    const note = reason === "managed-schema" ? unsure : "";
    io.err(`nightwell: the foreign key ${key} is not covered: ${reason}${note}\n`);
  }
  if (selection.unassessedKeys > 0) {
    io.err(
      `nightwell: foreign keys on managed-schema tables to the user table were not assessed, because no platform inventory matched: ${selection.unassessedKeys}.\n`,
    );
  }
  if (plan.output.shims.length === 0) {
    io.err(
      "nightwell: no shim was selected: no finding and no recorded dependency asks for one.\n",
    );
  } else {
    const late = plan.output.shims.filter(({ stage }) => stage === "after-schema");
    const after = late.map(({ apply }) => ` Apply ${apply} after your schema is loaded.`).join("");
    io.err(
      `nightwell: nothing was applied. Review the files, then apply them in the order of their numbers.${after}\n`,
    );
  }
  io.err(BODY_LIMIT);
  if (incomplete) {
    io.err(
      "nightwell: coverage is incomplete, so a shim may be missing; 'nightwell audit' lists each gap. Use --allow-gaps to accept it.\n",
    );
  }
  return exitCodeForCoverage(incomplete, args.allowGaps);
}

function renderCommand(args: Arguments, io: Io, api: Api, warn: Warn): number {
  if (args.out !== undefined) checkOutput(args.out, args.force);
  const text = readRegularFile(args.input ?? "", {
    maxBytes: MAX_DOCUMENT_BYTES,
    ownerOnly: false,
  });
  const report = api.parseReport(text);
  warn(report.connecting_role ?? undefined);
  return present(report, args, io, api);
}

function rulesCommand(args: Arguments, io: Io, api: Api): number {
  const pack = loadPack(args, io, api);
  const listing =
    args.action === "explain" ? explainRule(pack, args.ruleId ?? "") : listRules(pack);
  if (listing === null) {
    throw new UsageError(
      `The rule ${quote(args.ruleId ?? "")} is not in the pack. Run 'nightwell rules list' to see every rule id.`,
    );
  }
  io.out(renderListing(listing, chooseListingFormat(args, io)));
  return EXIT_OK;
}

function readsCommand(args: Arguments, io: Io): number {
  io.out(renderListing(listReads(loadReadList()), chooseListingFormat(args, io)));
  return EXIT_OK;
}

/** Runs the CLI on the given arguments and returns the exit code. */
export async function run(argv: readonly string[], io: Io, api: Api = publicApi): Promise<number> {
  try {
    const args = parseArguments(argv);
    if (args.version) {
      io.out(`${toolVersion()}\n`);
      return EXIT_OK;
    }
    if (args.help || args.command === null) {
      io.out(helpFor(args.command));
      return EXIT_OK;
    }
    // A warning about a weaker scan is not a note: --quiet does not drop it.
    const warn: Warn = (posture) => {
      if (args.tlsNoVerify) io.err(TLS_OFF_WARNING);
      const sentence = posture === undefined ? null : postureWarning(posture);
      if (sentence !== null) io.err(`nightwell: warning: ${sentence}\n`);
    };
    // Everything else on standard error except an error is a note; --quiet drops them all.
    const notes: Io = args.quiet ? { ...io, err: () => undefined } : io;
    switch (args.command) {
      case "audit":
        return await auditCommand(args, notes, api, warn);
      case "plan":
        return await planCommand(args, notes, api, warn);
      case "snapshot":
        return await snapshotCommand(args, notes, api, warn);
      case "render":
        return renderCommand(args, notes, api, warn);
      case "shims":
        return await shimsCommand(args, notes, api, warn);
      case "rules":
        return rulesCommand(args, notes, api);
      case "reads":
        return readsCommand(args, notes);
    }
  } catch (error) {
    // A message is encoded where it is made; the problems quote the input and are encoded here.
    const [first = UNEXPECTED, ...problems] = lines(error);
    io.err(`nightwell: ${first}\n`);
    for (const problem of problems) io.err(`${encodeForTerminal(problem)}\n`);
    if (error instanceof UsageError) io.err(`${HELP_HINT}\n`);
    return exitCodeFor(error);
  }
}
