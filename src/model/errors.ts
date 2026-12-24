import type { ConnectionFailure, ErrorKind } from "./enumerations.ts";

// The CLI maps these to exit codes; library code only throws them.
export abstract class NightwellError extends Error {
  abstract readonly kind: ErrorKind;
}

export class UsageError extends NightwellError {
  override readonly name = "UsageError";
  readonly kind = "usage";
}

export class ConfigurationError extends NightwellError {
  override readonly name: string = "ConfigurationError";
  readonly kind: ErrorKind = "configuration";
}

const MAX_PROBLEMS = 20;

// A snapshot, report or rule file that fails its schema.
export class InputFormatError extends ConfigurationError {
  override readonly name = "InputFormatError";
  readonly file: string | null;
  readonly problems: string[];

  constructor(message: string, file: string | null, problems: readonly string[]) {
    super(message);
    this.file = file;
    this.problems = problems.slice(0, MAX_PROBLEMS);
  }
}

export class ConnectionError extends NightwellError {
  override readonly name = "ConnectionError";
  readonly kind = "connection";
  readonly failure: ConnectionFailure;
  /** Text from the rule pack that helps with this failure on this host; null when none applies. */
  readonly hint: string | null;

  constructor(message: string, failure: ConnectionFailure, hint: string | null = null) {
    super(hint === null ? message : `${message} ${hint}`);
    this.failure = failure;
    this.hint = hint;
  }
}

export class RuntimeError extends NightwellError {
  override readonly name: string = "RuntimeError";
  readonly kind: ErrorKind = "runtime";
}

/** What a run that passes its deadline says. */
export const DEADLINE_PASSED =
  "The scan did not finish before its deadline; raise the timeout or narrow the scan.";

export class DeadlineError extends RuntimeError {
  override readonly name = "DeadlineError";
}

/**
 * A statement the server rejected. Only its SQLSTATE is kept, never the server's message; the
 * collector turns it into a coverage entry, and a failure it cannot turn into one is replaced by an
 * error of fixed wording before it leaves the library.
 */
export class StatementFailure extends RuntimeError {
  override readonly name = "StatementFailure";
  readonly sqlstate: string;

  constructor(sqlstate: string) {
    super("The database rejected a statement; the coverage entry of the query names its SQLSTATE.");
    this.sqlstate = sqlstate;
  }
}
