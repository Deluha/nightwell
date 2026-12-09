import * as publicApi from "../index.ts";
import { canonicalJson } from "../model/canonical.ts";
import { MAX_DOCUMENT_BYTES } from "../model/parse.ts";
import {
  ConfigurationError,
  InputFormatError,
  NightwellError,
  UsageError,
} from "../model/errors.ts";
import { postureWarning } from "../model/posture.ts";
import type { AuditReport } from "../model/report.ts";
import type { RolePosture } from "../model/snapshot.ts";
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
    return [`${error.message} ${FORMAT_HINT}`, ...error.problems.map((problem) => `  ${problem}`)];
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

async function auditCommand(args: Arguments, io: Io, api: Api, warn: Warn): Promise<number> {
  if (args.out !== undefined) checkOutput(args.out, args.force);
  let snapshot;
  if (args.snapshot === undefined) {
    snapshot = await collect(args, io, api, warn);
  } else {
    const text = readRegularFile(args.snapshot, { maxBytes: MAX_DOCUMENT_BYTES, ownerOnly: false });
    snapshot = api.parseSnapshot(text);
    warn(snapshot.header.connecting_role);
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

async function snapshotCommand(args: Arguments, io: Io, api: Api, warn: Warn): Promise<number> {
  const out = args.out ?? "";
  checkOutput(out, args.force);
  const taken = await collect(args, io, api, warn);
  emit(canonicalJson(taken), args, io);
  const incomplete = taken.coverage.some((entry) => entry.status !== "complete");
  if (incomplete) {
    io.err(
      "nightwell: coverage is incomplete; the snapshot lists each gap. Use --allow-gaps to accept it.\n",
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
  warn(report.connecting_role);
  return present(report, args, io, api);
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
      case "snapshot":
        return await snapshotCommand(args, notes, api, warn);
      case "render":
        return renderCommand(args, notes, api, warn);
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
