import type { ConnectionRules } from "../model/rule.ts";
import type { CatalogSnapshot, CoverageEntry, RolePosture } from "../model/snapshot.ts";
import { RuntimeError, StatementFailure } from "../model/errors.ts";
import { openSession, type Row, type Session, type TlsOptions } from "./connection.ts";
import { canonicalBytes } from "../model/canonical.ts";
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_TEXT } from "../model/parse.ts";
import { MAX_INPUT_BYTES } from "./lexer.ts";
import { loadQueries, type ShippedQuery } from "./queries.ts";
import { Redactor, type KeptStrings } from "./redact.ts";
import { buildSnapshot, shedToLimit, type RowsByQuery } from "./snapshot.ts";
import {
  DEADLINE_DEFAULT_MS,
  LOCK_TIMEOUT,
  DEPARSE_PAGE_SIZE,
  MAX_BYTES_PER_QUERY,
  MAX_ROWS_PER_QUERY,
  PAGE_SIZE,
  PREAMBLE,
  RELEASE_SAVEPOINT,
  ROLLBACK,
  ROLLBACK_TO_SAVEPOINT,
  SAVEPOINT,
  SET_TRANSACTION_TIMEOUT,
  TRANSACTION_TIMEOUT_MIN_VERSION,
} from "./statements.ts";

export interface CollectOptions {
  connectionString: string;
  deadlineMs?: number;
  signal?: AbortSignal;
  label?: string | null;
  keptStrings: KeptStrings;
  roleNames: readonly string[];
  /** Settings whose value is kept, when it holds only identifier characters, commas and spaces. */
  keptSettingValues: readonly string[];
  toolVersion: string;
  tls?: TlsOptions;
  /** The pack's connection data: placeholders, platform hosts and hints. */
  connection?: ConnectionRules;
}

const SERVER_QUERY = "server";
const POSTURE_QUERY = "connecting-role";
/** The pre-check of a relation outside the system catalogs; it runs for a query's `requires` and has no coverage entry. */
const RELATION_CHECK_QUERY = "relation-check";
const POSTURE_UNREADABLE =
  "The database did not report what the connecting role may do, so the scan stopped; check the connection.";
const STATEMENT_REFUSED =
  "The database refused a statement the scan needs, so the scan stopped; check the user of the connection and the server.";
const LOCK_TIMEOUT_REFUSED = `A statement waited longer than the ${LOCK_TIMEOUT} lock timeout, so the scan stopped; another session holds a lock the scan needs, so run it again later.`;
const SNAPSHOT_TOO_LARGE = `The snapshot is larger than ${MAX_DOCUMENT_TEXT}, so the scan stopped; scan a smaller database.`;
/** SQLSTATE of a lock that was not available within the lock timeout. */
const LOCK_NOT_AVAILABLE = "55P03";
/** A guard against a keyset that does not advance. */
const MAX_PAGES = 100_000;
const STATUS_BY_SQLSTATE: Readonly<Record<string, CoverageEntry["status"]>> = {
  "42501": "no-privilege",
  [LOCK_NOT_AVAILABLE]: "lock-timeout",
};

function failedCoverage(query: string, rows: number, sqlstate: string): CoverageEntry {
  const status = STATUS_BY_SQLSTATE[sqlstate];
  if (status !== undefined) return { query, status, rows, detail: null };
  // A statement timeout is the one failure that needs no code to explain it.
  return { query, status: "partial", rows, detail: sqlstate === "57014" ? null : sqlstate };
}

/** The posture row's four booleans; anything else stops the scan, so no snapshot lacks the field. */
function posture(rows: readonly Row[]): RolePosture {
  const row = rows[0];
  const keys = ["superuser", "bypass_rls", "owns_user_tables", "can_write"] as const;
  if (rows.length !== 1 || row === undefined || keys.some((key) => typeof row[key] !== "boolean")) {
    throw new RuntimeError(POSTURE_UNREADABLE);
  }
  return {
    superuser: row["superuser"] === true,
    bypass_rls: row["bypass_rls"] === true,
    owns_user_tables: row["owns_user_tables"] === true,
    can_write: row["can_write"] === true,
  };
}

/** Runs one page inside a savepoint, so a failed page does not end the transaction. */
async function page(
  session: Session,
  query: ShippedQuery,
  params: readonly unknown[] | undefined,
  maxRows?: number,
): Promise<Row[]> {
  await session.run(SAVEPOINT);
  const rows = await session.run(query, params, maxRows);
  await session.run(RELEASE_SAVEPOINT);
  return rows;
}

/**
 * R1: a relation outside the system catalogs is read only when the catalogs show it is a table with the
 * columns the query reads, that the role may read them and that row security would not run for the
 * role. Returns the named gap, or null when the query may run; a gap never reads the relation.
 */
async function precheck(
  session: Session,
  check: ShippedQuery,
  query: ShippedQuery,
): Promise<CoverageEntry | null> {
  const required = query.requires;
  if (required === null) return null;
  const gap = (status: CoverageEntry["status"]): CoverageEntry => ({
    query: query.name,
    status,
    rows: 0,
    detail: null,
  });
  let rows: Row[];
  try {
    rows = await page(session, check, [required.schema, required.relation, required.columns]);
  } catch (error) {
    if (!(error instanceof StatementFailure)) throw error;
    await session.run(ROLLBACK_TO_SAVEPOINT);
    return failedCoverage(query.name, 0, error.sqlstate);
  }
  const row = rows[0];
  const keys = ["present", "readable", "row_security_applies"] as const;
  if (rows.length !== 1 || row === undefined || keys.some((key) => typeof row[key] !== "boolean")) {
    return failedCoverage(query.name, 0, "XX000");
  }
  if (row["present"] !== true) return gap("relation-absent");
  if (row["readable"] !== true) return gap("no-privilege");
  if (row["row_security_applies"] === true) return gap("row-filtered");
  return null;
}

/** The parameters a keyset query takes after the page key and size: the role names or the field cap. */
function extraParams(query: ShippedQuery, roleNames: readonly string[]): unknown[] {
  if (query.params === "role-names") return [roleNames];
  return query.params === "field-cap" ? [MAX_INPUT_BYTES] : [];
}

const limitExceeded = (
  query: string,
  rows: readonly Row[],
  detail: "row limit" | "byte limit",
): CoverageEntry => ({ query, status: "limit-exceeded", rows: rows.length, detail });

/**
 * R10: the rows a query keeps are bounded in bytes as well as rows. Returns the count of rows that
 * fit in what is left of the budget after `used` bytes, and the total with them.
 */
function withinBytes(rows: readonly Row[], used: number): { count: number; total: number } {
  let total = used;
  for (const [i, row] of rows.entries()) {
    const next = total + canonicalBytes(row);
    if (next > MAX_BYTES_PER_QUERY) return { count: i, total };
    total = next;
  }
  return { count: rows.length, total };
}

async function readQuery(
  session: Session,
  query: ShippedQuery,
  roleNames: readonly string[],
  check: ShippedQuery,
): Promise<{ rows: Row[]; coverage: CoverageEntry }> {
  const gap = await precheck(session, check, query);
  if (gap !== null) return { rows: [], coverage: gap };
  let rows: Row[] = [];
  try {
    if (query.page === "single") {
      // The rows of a user-writable table are bounded on the wire: one row past the cap is read, so
      // the cap itself can be told from an overflow, and the rest is never sent.
      const read = await page(
        session,
        query,
        query.params === "field-cap" ? [MAX_INPUT_BYTES] : undefined,
        MAX_ROWS_PER_QUERY + 1,
      );
      rows = read.slice(0, MAX_ROWS_PER_QUERY);
      // Only the rows within the row cap are measured; the first limit reached is reported.
      const fit = withinBytes(rows, 0);
      if (fit.count < rows.length) {
        rows = rows.slice(0, fit.count);
        return { rows, coverage: limitExceeded(query.name, rows, "byte limit") };
      }
      if (read.length > MAX_ROWS_PER_QUERY) {
        return { rows, coverage: limitExceeded(query.name, rows, "row limit") };
      }
    } else {
      const size = query.deparse ? DEPARSE_PAGE_SIZE : PAGE_SIZE;
      let after = "0";
      let bytes = 0;
      // A page that holds fewer rows than keys is not the last: the rows of a key may be none. Only
      // a page without rows ends the read, and the next page starts after the last row's key.
      for (let pages = 0; pages < MAX_PAGES; pages++) {
        const params = [after, size, ...extraParams(query, roleNames)];
        const rowsOfPage = await page(session, query, params);
        if (rowsOfPage.length === 0) break;
        // Exactly the cap is complete only if the next page is empty, so only a row past it is an
        // overflow.
        const overRows = rows.length + rowsOfPage.length > MAX_ROWS_PER_QUERY;
        const within = rowsOfPage.slice(0, MAX_ROWS_PER_QUERY - rows.length);
        const fit = withinBytes(within, bytes);
        for (const row of within.slice(0, fit.count)) rows.push(row);
        // The rows past the row cap are never measured; the first limit reached is reported.
        if (fit.count < within.length) {
          return { rows, coverage: limitExceeded(query.name, rows, "byte limit") };
        }
        if (overRows) return { rows, coverage: limitExceeded(query.name, rows, "row limit") };
        bytes = fit.total;
        const last = String(rowsOfPage.at(-1)?.["page_key"]);
        if (last === after) {
          return { rows, coverage: failedCoverage(query.name, rows.length, "XX000") };
        }
        after = last;
      }
    }
  } catch (error) {
    if (!(error instanceof StatementFailure)) throw error;
    await session.run(ROLLBACK_TO_SAVEPOINT);
    return { rows, coverage: failedCoverage(query.name, rows.length, error.sqlstate) };
  }
  return {
    rows,
    coverage: { query: query.name, status: "complete", rows: rows.length, detail: null },
  };
}

/**
 * Reads the catalogs of one database in a single read-only transaction and returns the redacted
 * snapshot. Errors carry fixed wording only; nothing the server says reaches an error or the snapshot.
 */
export async function collectSnapshot(options: CollectOptions): Promise<CatalogSnapshot> {
  const queries = loadQueries();
  const server = queries.find((query) => query.name === SERVER_QUERY);
  const postureQuery = queries.find((query) => query.name === POSTURE_QUERY);
  const relationCheck = queries.find((query) => query.name === RELATION_CHECK_QUERY);
  if (server === undefined || postureQuery === undefined || relationCheck === undefined)
    throw new RuntimeError("A shipped query is missing; reinstall nightwell.");
  const session = await openSession(options.connectionString, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    deadlineMs: options.deadlineMs ?? DEADLINE_DEFAULT_MS,
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    ...(options.connection === undefined ? {} : { connection: options.connection }),
  });
  try {
    for (const statement of PREAMBLE) await session.run(statement);
    const serverRows = await session.run(server);
    const serverVersionNum = Number(serverRows[0]?.["server_version_num"]);
    if (!Number.isInteger(serverVersionNum)) {
      throw new RuntimeError("The server did not report its version; check the connection string.");
    }
    if (serverVersionNum >= TRANSACTION_TIMEOUT_MIN_VERSION) {
      await session.run(SET_TRANSACTION_TIMEOUT);
    }

    // Read like the server query: a failure stops the scan, because a snapshot always carries the field.
    const postureRows = await session.run(postureQuery);
    const connectingRole = posture(postureRows);

    const coverage: CoverageEntry[] = [
      { query: SERVER_QUERY, status: "complete", rows: serverRows.length, detail: null },
      { query: POSTURE_QUERY, status: "complete", rows: postureRows.length, detail: null },
    ];
    let rows: Record<string, Row[]> = {};
    const others = queries.filter(
      (query) =>
        query.name !== SERVER_QUERY &&
        query.name !== POSTURE_QUERY &&
        query.name !== RELATION_CHECK_QUERY,
    );
    // Deparse functions take locks, so they run last.
    for (const query of [...others.filter((q) => !q.deparse), ...others.filter((q) => q.deparse)]) {
      if (query.minServerVersion > serverVersionNum) {
        coverage.push({ query: query.name, status: "relation-absent", rows: 0, detail: null });
        continue;
      }
      const result = await readQuery(session, query, options.roleNames, relationCheck);
      rows[query.name] = result.rows;
      coverage.push(result.coverage);
    }
    const built = buildSnapshot(rows satisfies RowsByQuery, {
      toolVersion: options.toolVersion,
      label: options.label ?? null,
      serverVersionNum,
      createdAt: new Date().toISOString(),
      tls: session.tls,
      platformHost: session.platformHost,
      connectingRole,
      coverage,
      redactor: new Redactor(options.keptStrings, options.keptSettingValues),
    });
    // The rows are no longer needed: release them before the snapshot is sized and cut.
    rows = {};
    // The collector writes no more than a reader accepts, measured on the canonical form that is written:
    // rows over the limit are left out and named in the coverage; only a snapshot that cannot be cut to fit stops the scan.
    const snapshot = shedToLimit(built, MAX_DOCUMENT_BYTES);
    if (snapshot !== built && canonicalBytes(snapshot) > MAX_DOCUMENT_BYTES) {
      throw new RuntimeError(SNAPSHOT_TOO_LARGE);
    }
    return snapshot;
  } catch (error) {
    // A statement failure that no coverage entry records, such as a savepoint that cannot be rolled
    // back, must not leave the library with a message about a query.
    if (!(error instanceof StatementFailure)) throw error;
    // Only a path that belongs to no one relation can refuse the scan; a lock timeout there names the lock.
    throw new RuntimeError(
      error.sqlstate === LOCK_NOT_AVAILABLE ? LOCK_TIMEOUT_REFUSED : STATEMENT_REFUSED,
    );
  } finally {
    await session.run(ROLLBACK).catch(() => undefined);
    await session.close();
  }
}
