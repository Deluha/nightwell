import * as publicApi from "../index.ts";
import { canonicalJson } from "../model/canonical.ts";
import { MAX_DOCUMENT_BYTES } from "../model/parse.ts";
import { InputFormatError, NightwellError, UsageError } from "../model/errors.ts";
import type { AuditReport } from "../model/report.ts";
import { encodeForTerminal } from "../report/encode.ts";
import { toolVersion } from "../tool-version.ts";
import { parseArguments, type Arguments } from "./args.ts";
import { DEFAULT_DB_SOURCE, resolveDatabase } from "./db-source.ts";
import { exitCodeFor, exitCodeForCoverage, EXIT_OK } from "./exit.ts";
import { checkOutput, quote, readRegularFile, writeOutput } from "./files.ts";
import { helpFor } from "./help.ts";
import type { Io } from "./io.ts";
import { chooseFormat, renderOptions } from "./output.ts";

export type Api = Pick<
  typeof publicApi,
  "analyze" | "collectSnapshot" | "loadRulePack" | "parseReport" | "parseSnapshot" | "render"
>;

const FORMAT_HINT = "Check the file, or make a new snapshot with 'nightwell snapshot'.";
const UNEXPECTED =
  "An unexpected error stopped the run. Run it again; if it repeats, report it without attaching a snapshot or a report.";
const HELP_HINT = "Run 'nightwell --help' for usage.";

/** The lines of an error's report: the first is the message, any others are its problems. */
function lines(error: unknown): string[] {
  if (error instanceof InputFormatError) {
    return [`${error.message} ${FORMAT_HINT}`, ...error.problems.map((problem) => `  ${problem}`)];
  }
  // Library errors carry fixed wording; anything else is replaced by one.
  return [error instanceof NightwellError ? error.message : UNEXPECTED];
}

async function collect(args: Arguments, io: Io, api: Api) {
  const connectionString = await resolveDatabase(args.db ?? DEFAULT_DB_SOURCE, io);
  if (args.verbose) io.err("nightwell: opening the database connection\n");
  const snapshot = await api.collectSnapshot({
    connectionString,
    ...(args.timeoutMs === undefined ? {} : { deadlineMs: args.timeoutMs }),
    ...(io.signal === undefined ? {} : { signal: io.signal }),
  });
  if (args.verbose) {
    io.err(`nightwell: ran ${snapshot.coverage.length} queries\n`);
    for (const entry of snapshot.coverage) {
      const line = `${entry.query}: ${entry.rows} rows, ${entry.status}`;
      io.err(`  ${encodeForTerminal(line)}\n`);
    }
  }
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

/** Prints the report in the chosen form and returns the exit code its coverage asks for. */
function present(report: AuditReport, args: Arguments, io: Io, api: Api): number {
  emit(api.render(report, chooseFormat(args, io), renderOptions(args, io)), args, io);
  const incomplete = report.inputs.database === "incomplete";
  if (incomplete) {
    io.err(
      "nightwell: coverage is incomplete; the report lists each gap. Use --allow-gaps to accept it.\n",
    );
  }
  return exitCodeForCoverage(incomplete, args.allowGaps);
}

async function auditCommand(args: Arguments, io: Io, api: Api): Promise<number> {
  if (args.out !== undefined) checkOutput(args.out, args.force);
  let snapshot;
  if (args.snapshot === undefined) {
    snapshot = await collect(args, io, api);
  } else {
    const text = readRegularFile(args.snapshot, { maxBytes: MAX_DOCUMENT_BYTES, ownerOnly: false });
    snapshot = api.parseSnapshot(text);
  }
  const analysis = api.analyze(
    snapshot,
    api.loadRulePack(),
    args.exposedSchemas === undefined ? {} : { exposedSchemas: args.exposedSchemas },
  );
  if (args.verbose) {
    io.err(`nightwell: analysis done, ${analysis.findings.length} findings\n`);
  }
  return present({ ...analysis, label: args.label }, args, io, api);
}

async function snapshotCommand(args: Arguments, io: Io, api: Api): Promise<number> {
  const out = args.out ?? "";
  checkOutput(out, args.force);
  const taken = await collect(args, io, api);
  emit(canonicalJson(taken), args, io);
  const incomplete = taken.coverage.some((entry) => entry.status !== "complete");
  if (incomplete) {
    io.err(
      "nightwell: coverage is incomplete; the snapshot lists each gap. Use --allow-gaps to accept it.\n",
    );
  }
  return exitCodeForCoverage(incomplete, args.allowGaps);
}

function renderCommand(args: Arguments, io: Io, api: Api): number {
  if (args.out !== undefined) checkOutput(args.out, args.force);
  const text = readRegularFile(args.input ?? "", {
    maxBytes: MAX_DOCUMENT_BYTES,
    ownerOnly: false,
  });
  return present(api.parseReport(text), args, io, api);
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
    // Everything on standard error except an error is a note; --quiet drops them all.
    const notes: Io = args.quiet ? { ...io, err: () => undefined } : io;
    switch (args.command) {
      case "audit":
        return await auditCommand(args, notes, api);
      case "snapshot":
        return await snapshotCommand(args, notes, api);
      case "render":
        return renderCommand(args, notes, api);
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
