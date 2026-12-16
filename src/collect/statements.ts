// The fixed statement set of R1: nothing else is ever sent to a scanned database. The session in
// connection.ts refuses any text that is not listed here or loaded by queries.ts.

export const LOCK_TIMEOUT = "1s";
export const STATEMENT_TIMEOUT = "15s";
export const IDLE_IN_TRANSACTION_TIMEOUT = "30s";
export const TRANSACTION_TIMEOUT = "120s";
/** The first server version number that has `transaction_timeout`. */
export const TRANSACTION_TIMEOUT_MIN_VERSION = 170000;

export const DEADLINE_DEFAULT_MS = 120_000;
/** Bounds a single query on the client, a little above the server's statement timeout. */
export const QUERY_TIMEOUT_MS = 20_000;
export const DEPARSE_PAGE_SIZE = 200;
export const PAGE_SIZE = 1000;
/** The rows one query may return across its keyset pages; a query that reaches it stops and is limit-exceeded. */
export const MAX_ROWS_PER_QUERY = 200_000;
/**
 * A bound on the rows one query keeps, as read, measured as canonical JSON; not total memory, as a
 * single-page read or one page is held whole before it is measured. It is not the snapshot size:
 * the snapshot drops page keys and redacts routine bodies, so it can be far smaller than the rows
 * read.
 */
export const MAX_BYTES_PER_QUERY = 256 * 1024 * 1024;

export const BEGIN = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
export const SET_STATEMENT_TIMEOUT = `SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`;
export const SET_LOCK_TIMEOUT = `SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`;
export const SET_IDLE_TIMEOUT = `SET LOCAL idle_in_transaction_session_timeout = '${IDLE_IN_TRANSACTION_TIMEOUT}'`;
export const SET_SEARCH_PATH = "SET LOCAL search_path = pg_catalog";
/** With it, a read that a row security policy would filter fails instead of running a policy function. */
export const SET_ROW_SECURITY = "SET LOCAL row_security = off";
export const SET_TRANSACTION_TIMEOUT = `SET LOCAL transaction_timeout = '${TRANSACTION_TIMEOUT}'`;
export const SAVEPOINT = "SAVEPOINT nightwell_page";
export const RELEASE_SAVEPOINT = "RELEASE SAVEPOINT nightwell_page";
export const ROLLBACK_TO_SAVEPOINT = "ROLLBACK TO SAVEPOINT nightwell_page";
export const ROLLBACK = "ROLLBACK";

/** The preamble in the order it is sent; the transaction timeout follows once the version is known. */
export const PREAMBLE = [
  BEGIN,
  SET_STATEMENT_TIMEOUT,
  SET_LOCK_TIMEOUT,
  SET_IDLE_TIMEOUT,
  SET_SEARCH_PATH,
  SET_ROW_SECURITY,
] as const;

export const FIXED_STATEMENTS: ReadonlySet<string> = new Set([
  ...PREAMBLE,
  SET_TRANSACTION_TIMEOUT,
  SAVEPOINT,
  RELEASE_SAVEPOINT,
  ROLLBACK_TO_SAVEPOINT,
  ROLLBACK,
]);
