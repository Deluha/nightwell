import * as publicApi from "../index.ts";
import { canonicalJson, escapeForTerminal } from "../model/canonical.ts";
import { MAX_DOCUMENT_BYTES } from "../model/parse.ts";
import { InputFormatError, NightwellError, UsageError } from "../model/errors.ts";
import { toolVersion } from "../tool-version.ts";
import { parseArguments, type Arguments } from "./args.ts";
import { DEFAULT_DB_SOURCE, resolveDatabase } from "./db-source.ts";
import { exitCodeFor, exitCodeForCoverage, EXIT_OK } from "./exit.ts";
import { checkOutput, quote, readRegularFile, writeOutput } from "./files.ts";
import { HELP } from "./help.ts";
import type { Io } from "./io.ts";

export type Api = Pick<
  typeof publicApi,
  "analyze" | "collectSnapshot" | "loadRulePack" | "parseSnapshot" | "render"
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
  return api.collectSnapshot({
    connectionString,
    ...(args.timeoutMs === undefined ? {} : { deadlineMs: args.timeoutMs }),
    ...(io.signal === undefined ? {} : { signal: io.signal }),
  });
}

function emit(text: string, out: string | undefined, io: Io): void {
  if (out === undefined) {
    io.out(text);
  } else {
    writeOutput(out, text);
    io.err(`nightwell: wrote ${quote(out)}\n`);
  }
}

async function auditCommand(args: Arguments, io: Io, api: Api): Promise<number> {
  if (args.out !== undefined) checkOutput(args.out);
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
  const report = { ...analysis, label: args.label };
  emit(api.render(report, "json"), args.out, io);

  const incomplete = report.inputs.database === "incomplete";
  if (incomplete) {
    io.err(
      "nightwell: coverage is incomplete; the report lists each gap. Use --allow-gaps to accept it.\n",
    );
  }
  return exitCodeForCoverage(incomplete, args.allowGaps);
}

async function snapshotCommand(args: Arguments, io: Io, api: Api): Promise<number> {
  const out = args.out ?? "";
  checkOutput(out);
  const taken = await collect(args, io, api);
  emit(canonicalJson(taken), out, io);
  const incomplete = taken.coverage.some((entry) => entry.status !== "complete");
  if (incomplete) {
    io.err(
      "nightwell: coverage is incomplete; the snapshot lists each gap. Use --allow-gaps to accept it.\n",
    );
  }
  return exitCodeForCoverage(incomplete, args.allowGaps);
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
      io.out(HELP);
      return EXIT_OK;
    }
    return await (args.command === "audit"
      ? auditCommand(args, io, api)
      : snapshotCommand(args, io, api));
  } catch (error) {
    const [first = UNEXPECTED, ...problems] = lines(error);
    io.err(`nightwell: ${escapeForTerminal(first)}\n`);
    for (const problem of problems) io.err(`${escapeForTerminal(problem)}\n`);
    if (error instanceof UsageError) io.err(`${HELP_HINT}\n`);
    return exitCodeFor(error);
  }
}
