import { NightwellError } from "../model/errors.ts";

// Defined once here and documented in docs/stability.md.
export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_RUNTIME = 3;
export const EXIT_GAPS = 4;

/**
 * The exit code of a failure: a usage or configuration error is 2, a connection or runtime error and
 * anything unexpected is 3. A failure outranks incomplete coverage (4), which exists only on success.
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
