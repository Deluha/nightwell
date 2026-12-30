import { NightwellError } from "../model/errors.ts";

// Defined once here and documented in docs/stability.md.
export const EXIT_OK = 0;
/** `check` found what fails its gate. */
export const EXIT_GATE = 1;
export const EXIT_USAGE = 2;
export const EXIT_RUNTIME = 3;
export const EXIT_GAPS = 4;

/**
 * The exit code of a failure: a usage or configuration error is 2, a connection or runtime error and
 * anything unexpected is 3. A failure outranks a failed gate (1) and incomplete coverage (4), which
 * exist only on success; a failed gate outranks incomplete coverage.
 */
export function exitCodeFor(error: unknown): number {
  if (error instanceof NightwellError) {
    return error.kind === "usage" || error.kind === "configuration" ? EXIT_USAGE : EXIT_RUNTIME;
  }
  return EXIT_RUNTIME;
}

/** The exit code of a run that finished: 4 when coverage is incomplete, unless the gaps are allowed. */
export function exitCodeForCoverage(incomplete: boolean, allowGaps: boolean): number {
  return incomplete && !allowGaps ? EXIT_GAPS : EXIT_OK;
}
