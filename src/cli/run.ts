import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import process from "node:process";
import { loadReadList } from "../collect/queries.ts";
import { scanProject, type Scan } from "../codescan/scan.ts";
import { cancelled } from "../codescan/walk.ts";
import { DEADLINE_DEFAULT_MS } from "../collect/statements.ts";
import { makeBaseline } from "../gate/baseline.ts";
import { compare, compareForUpdate, DEFAULT_FAIL_ON } from "../gate/compare.ts";
import * as publicApi from "../index.ts";
import {
  BASELINE_FILE_NAME,
  MAX_SKIPPED_FILES,
  type Baseline,
  type CheckDocument,
  type SkippedFile,
} from "../model/baseline.ts";
import { canonicalJson } from "../model/canonical.ts";
import { INPUTS, type CheckFormat } from "../model/enumerations.ts";
import { MAX_DOCUMENT_BYTES, parseBaseline } from "../model/parse.ts";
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
import { renderAnnotations } from "../report/annotations.ts";
import { renderCheckTerminal } from "../report/check-terminal.ts";
import { encodeForTerminal } from "../report/encode.ts";
import { renderPlanMarkdown } from "../report/plan-markdown.ts";
import { renderPlanTerminal } from "../report/plan-terminal.ts";
import { explainRule, listReads, listRules, renderListing } from "../report/listings.ts";
import { MAX_SARIF_RESULTS, renderSarif, sarifLeftOut } from "../report/sarif.ts";
import { loadShims } from "../shims/load.ts";
import { selectShims } from "../shims/select.ts";
import { planShims, possibleNames, SCRIPT_FILE } from "../shims/write-plan.ts";
import { toolVersion } from "../tool-version.ts";
import { parseArguments, type Arguments } from "./args.ts";
import { assertKnownRules } from "../model/config.ts";
import {
  configWarnings,
  ConfigFileError,
  loadConfig,
  repositoryRoot,
  staleSuppressions,
  today,
  withConfig,
  type LoadedConfig,
} from "./config.ts";
import { databaseRequested, DEFAULT_DB_SOURCE, resolveDatabase } from "./db-source.ts";
import { exitCodeFor, exitCodeForCoverage, EXIT_GAPS, EXIT_GATE, EXIT_OK } from "./exit.ts";
import {
  checkOutput,
  checkOutputDirectory,
  CONNECTION_STRING_PLACEHOLDER,
  containsConnectionString,
  quote,
  readRegularFile,
  writeOutput,
  writeOutputDirectory,
} from "./files.ts";
import { helpFor } from "./help.ts";
import type { Io } from "./io.ts";
import { chooseFormat, chooseListingFormat, renderOptions } from "./output.ts";
import { readTrustedSources } from "./trusted-gate.ts";
import {
  GitError,
  openRepository,
  trackedFiles,
  type GitSetting,
  type Repository,
} from "./trusted-ref.ts";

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

/** Says what a SARIF run could not hold. */
function noteLeftOut(count: number, io: Io): void {
  if (count === 0) return;
  io.err(
    `nightwell: ${count} results past the limit of ${MAX_SARIF_RESULTS} of a SARIF run were left out.\n`,
  );
}

/** Prints the report in the chosen form. */
function present(report: AuditReport, args: Arguments, io: Io, api: Api): number {
  const format = chooseFormat(args, io);
  const text = api.render(report, format, renderOptions(args, io));
  if (format === "sarif") noteLeftOut(sarifLeftOut(report), io);
  return finish(text, report, args, io);
}

const notADirectory = (command: string): string =>
  `The directory given to '${command}' cannot be read as a directory. Check the path and its permissions.`;
const emptyDirectory = (command: string): string =>
  `The directory given to '${command}' is empty. Name one, or leave the argument out to use the working directory.`;

/** The directory `plan` or `check` names, refused before any scan when it is none. */
function scannedDirectory(given: Arguments, io: Io): string {
  const cwd = resolve(io.cwd ?? process.cwd());
  if (given.directory === undefined) return cwd;
  const command = given.command ?? "";
  if (given.directory === "") throw new UsageError(emptyDirectory(command));
  const directory = resolve(cwd, given.directory);
  try {
    if (statSync(directory).isDirectory()) return directory;
  } catch {
    // The argument is not echoed: it may be a connection string put in the wrong place (R9).
  }
  throw new UsageError(notADirectory(command));
}

/** Loads a pack; a fault in it gets the remedy given, never the hint about snapshots. */
function packFrom(load: () => RulePack, remedy: string): RulePack {
  try {
    return load();
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    throw new ConfigFileError(`${error.message}${remedy}`, error.file, error.problems);
  }
}

/** The built-in pack alone, so that its fault is never put on an external one. */
function loadBuiltIn(api: Api): RulePack {
  return packFrom(() => api.loadRulePack(), "");
}

/** The built-in pack, with the external pack `--rules` names when it is given. */
function loadPack(args: Arguments, io: Io, api: Api, builtIn = loadBuiltIn(api)): RulePack {
  const { rules } = args;
  if (rules === undefined) return builtIn;
  return packFrom(
    () => api.loadRulePack({ external: resolve(io.cwd ?? process.cwd(), rules) }),
    ` Correct the pack in ${quote(rules)}.`,
  );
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

/** The end of the run's time, on the clock of `performance.now`. */
const deadlineOf = (args: Arguments): number =>
  performance.now() + (args.timeoutMs ?? DEADLINE_DEFAULT_MS);

/** The one path of `audit`, `plan` and `check`: the report, and the arguments with the configuration's. */
async function auditReport(
  given: Arguments,
  io: Io,
  api: Api,
  warn: Warn,
  run: { deadline?: number; config?: LoadedConfig | null; builtIn?: RulePack } = {},
) {
  if (given.out !== undefined) checkOutput(given.out, given.force);
  const deadline = run.deadline ?? deadlineOf(given);
  // The file is read and checked before any scan, so a mistake in it costs no connection.
  const pack = loadPack(given, io, api, run.builtIn);
  const { code } = loadCodePack();
  const root = scannedDirectory(given, io);
  // A configuration that is passed in, or none, is the trusted ref's.
  const loaded =
    run.config === undefined
      ? loadConfig(given, io, api.parseConfig, code.key_shapes, root)
      : run.config;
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
  let stale: string[] = [];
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
    stale = staleSuppressions(loaded.config, report.findings, databaseRead, configScanned);
  }
  for (const line of directiveWarnings(notes, ignored)) io.err(line);
  const skipReason: Scan["skipReason"] = (path, kind) => scan.skipReason(path, kind);
  return { report, args, pack, config: loaded?.config, stale, skipReason };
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

/** The baseline at the path, or null when nothing is there. */
function readBaseline(path: string, shown: string): Baseline | null {
  try {
    lstatSync(path);
  } catch {
    return null;
  }
  const text = readRegularFile(path, { maxBytes: MAX_DOCUMENT_BYTES, ownerOnly: false });
  try {
    return parseBaseline(text);
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    throw new ConfigFileError(
      `${error.message} Nothing was changed. Correct ${quote(shown)}, or name another file with --baseline.`,
      shown,
      error.problems,
    );
  }
}

/** Where the baseline is: `--baseline`, else in the scanned directory. */
function baselinePath(args: Arguments, io: Io, root: string) {
  const cwd = resolve(io.cwd ?? process.cwd());
  if (args.baseline !== undefined) {
    // Before `resolve` puts the working directory in front of it (R9).
    if (containsConnectionString(args.baseline)) {
      throw new ConfigurationError(
        `The file ${CONNECTION_STRING_PLACEHOLDER} cannot be read. Check the path and its permissions.`,
      );
    }
    return { path: resolve(cwd, args.baseline), shown: args.baseline };
  }
  const path = resolve(root, BASELINE_FILE_NAME);
  return { path, shown: relative(cwd, path) };
}

/**
 * True when both paths name one file: the same name, letter case aside as some file systems have it,
 * in what is one directory, or the same thing there. Without a directory, nothing can be written.
 */
function sameFile(a: string, b: string): boolean {
  const identity = (path: string): string => {
    const { dev, ino } = statSync(path);
    return `${dev}:${ino}`;
  };
  try {
    const named = basename(a).toLowerCase() === basename(b).toLowerCase();
    return (named && identity(dirname(a)) === identity(dirname(b))) || identity(a) === identity(b);
  } catch {
    return false;
  }
}

/** Writes the baseline, unless `check` could not read it back. */
function writeBaseline(file: { path: string; shown: string }, baseline: Baseline): void {
  const text = canonicalJson(baseline);
  try {
    parseBaseline(text);
  } catch (error) {
    if (!(error instanceof InputFormatError)) throw error;
    throw new ConfigFileError(
      "The scan's result cannot be recorded as a gate baseline, so nothing was written.",
      file.shown,
      error.problems,
    );
  }
  writeOutput(file.path, text, true);
}

/**
 * The files git tracks that the scan would take and did not read. Null when they cannot be listed:
 * no repository, no git, or too many of them. A trusted ref's run gives its repository, and fails
 * where this would say null.
 */
async function skippedFiles(
  setting: GitSetting,
  directory: string,
  skipReason: Scan["skipReason"],
  trusted: Repository | null,
): Promise<SkippedFile[] | null> {
  try {
    const from = trusted === null ? realpathSync(directory) : directory;
    const root = trusted?.root ?? repositoryRoot(from);
    if (root === null) return null;
    const repository = trusted ?? openRepository(setting, root);
    const below = relative(root, from).split(sep).join("/");
    const skipped: SkippedFile[] = [];
    for (const { path, name, kind, commit } of await trackedFiles(repository, below)) {
      const reason = skipReason(name, kind);
      if (reason === null) continue;
      if (skipped.length === MAX_SKIPPED_FILES) {
        if (trusted === null) return null;
        throw new ConfigurationError(
          `More than ${MAX_SKIPPED_FILES} tracked files are not read, which --trusted-ref cannot compare. Ignore them in the configuration on the trusted branch.`,
        );
      }
      // The reason is "submodule" exactly where there is a commit.
      skipped.push({ path, reason, ...(commit === undefined ? {} : { commit }) });
    }
    return skipped;
  } catch (error) {
    if (trusted === null && error instanceof GitError) return null;
    throw error;
  }
}

async function checkCommand(given: Arguments, io: Io, api: Api, warn: Warn): Promise<number> {
  const directory = scannedDirectory(given, io);
  const file = baselinePath(given, io, directory);
  if (given.out !== undefined && sameFile(resolve(io.cwd ?? process.cwd(), given.out), file.path)) {
    throw new UsageError("The flag --out names the gate baseline. Choose another file.");
  }
  const deadline = deadlineOf(given);
  const setting: GitSetting = {
    env: io.env,
    cwd: resolve(io.cwd ?? process.cwd()),
    signal: io.signal,
    deadline,
  };
  // Loaded before the ref and the baseline are read, so that its refusal is what gets reported. An
  // external pack is loaded after them: --trusted-ref has to refuse a linked path to it first.
  const builtIn = loadBuiltIn(api);
  // Before the scan: a scan that no baseline can judge or take is of no use.
  const trusted =
    given.trustedRef === undefined
      ? null
      : await readTrustedSources({
          args: given,
          ref: given.trustedRef,
          io,
          parse: api.parseConfig,
          keyShapes: loadCodePack().code.key_shapes,
          directory,
          setting,
        });
  const old = trusted?.baseline ?? readBaseline(file.path, file.shown);
  if (given.updateBaseline) checkOutput(file.path, true);
  else if (old === null) {
    throw new UsageError(
      `No gate baseline at ${quote(file.shown)}. Create it with 'nightwell check --update-baseline', keeping the other arguments.`,
    );
  }
  const { report, args, pack, config, stale, skipReason } = await auditReport(
    given,
    io,
    api,
    warn,
    { deadline, builtIn, ...(trusted === null ? {} : { config: trusted.config }) },
  );
  const incomplete = INPUTS.filter((input) => report.inputs[input] === "incomplete");
  const failOn = given.failOn ?? config?.gate?.fail_on ?? DEFAULT_FAIL_ON;
  if (given.updateBaseline && incomplete.length > 0 && !args.allowGaps) {
    io.err(
      `nightwell: coverage is incomplete (${incomplete.join(", ")}), so the baseline is not written; 'nightwell audit' lists each gap. Use --allow-gaps to accept it.\n`,
    );
    return EXIT_GAPS;
  }
  const skipped = await skippedFiles(setting, directory, skipReason, trusted?.repository ?? null);
  const scan = { report, pack, failOn, skipped };
  const compared =
    given.updateBaseline || old === null
      ? compareForUpdate({ previous: old, ...scan })
      : compare({
          baseline: old,
          ...scan,
          trusted: trusted && {
            commit: trusted.commit,
            changes: trusted.changes,
            // An external pack is the ref's only as an unchanged directory of the repository.
            packHeld: (rule) =>
              pack.external.some((one) => one.rule_ids.includes(rule))
                ? trusted.externalPackHeld
                : trusted.builtInPackHeld,
          },
        });
  const document: CheckDocument = { ...compared, stale_suppressions: stale };
  if (given.updateBaseline) {
    const made = makeBaseline(report, pack, old, skipped);
    writeBaseline(file, made.baseline);
    io.err(`nightwell: wrote ${quote(file.shown)}\n`);
    for (const input of made.kept) {
      io.err(
        `nightwell: the ${input} input was not scanned, so its entries in the baseline are kept.\n`,
      );
    }
    for (const { input, count } of made.retained) {
      io.err(
        `nightwell: the ${input} input was scanned incompletely, so it cannot tell what is gone; entries kept that this scan did not find: ${count}.\n`,
      );
    }
  }
  const forms: Record<CheckFormat, () => string> = {
    terminal: () => renderCheckTerminal(document, renderOptions(args, io)),
    json: () => canonicalJson(document),
    sarif: () => {
      const check = { document, rules: pack.rules };
      noteLeftOut(sarifLeftOut(report, check), io);
      return renderSarif(report, check);
    },
    annotations: () => renderAnnotations(report, document),
  };
  emit(forms[given.checkFormat ?? "terminal"](), args, io);
  if (incomplete.length > 0) {
    const advice = args.allowGaps ? "" : " Use --allow-gaps to accept it.";
    io.err(`nightwell: coverage is incomplete; 'nightwell audit' lists each gap.${advice}\n`);
  }
  if (document.result === "fail") return EXIT_GATE;
  return exitCodeForCoverage(incomplete.length > 0, args.allowGaps);
}

async function snapshotCommand(args: Arguments, io: Io, api: Api, warn: Warn): Promise<number> {
  const out = args.out ?? "";
  checkOutput(out, args.force);
  // Loaded here so that a fault in it is reported as the pack's, before any connection.
  const pack = loadPack(args, io, api);
  const collected = await collect(args, io, api, warn);
  // The key lives only for this call: nothing stores it, so no pseudonym can be reversed afterwards.
  const taken = args.pseudonymize
    ? pseudonymize(collected, keepFromPack(pack), randomBytes(32))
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
      case "check":
        return await checkCommand(args, notes, api, warn);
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
