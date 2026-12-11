import { createRequire } from "node:module";
import { isIP } from "node:net";
import type pg from "pg";
import { globMatches } from "../engine/match.ts";
import type { ConnectionFailure, TlsState } from "../model/enumerations.ts";
import type { ConnectionRules } from "../model/rule.ts";
import {
  ConfigurationError,
  ConnectionError,
  DeadlineError,
  RuntimeError,
  StatementFailure,
} from "../model/errors.ts";
import { isShippedQuery, type ShippedQuery } from "./queries.ts";
import { DEADLINE_DEFAULT_MS, FIXED_STATEMENTS, QUERY_TIMEOUT_MS } from "./statements.ts";

export type Row = Record<string, unknown>;

export interface Session {
  /** What the connection negotiated; the snapshot records it. */
  tls: TlsState;
  /** The host matched the pack's platform host shapes; the host itself is never kept. */
  platformHost: boolean;
  /**
   * Sends one statement of the fixed set, or one shipped query, and returns its rows. With `maxRows`
   * the server stops sending at that many rows, and the rest of the result is never read.
   */
  run: (
    statement: string | ShippedQuery,
    params?: readonly unknown[],
    maxRows?: number,
  ) => Promise<Row[]>;
  /** Idempotent; always call it in `finally`. */
  close: () => Promise<void>;
}

/** `ca` is PEM text that replaces the default trusted roots for this connection; `verify` defaults to true. */
export interface TlsOptions {
  ca?: string;
  verify?: boolean;
}

export interface SessionOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
  tls?: TlsOptions;
  /** The platform-specific connection data of the rule pack; without it no hint is given. */
  connection?: ConnectionRules;
}

const SSL_MODES = ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"] as const;
type SslMode = (typeof SSL_MODES)[number];
const PLAIN_MODES: readonly SslMode[] = ["disable", "allow", "prefer"];
const ALLOWED_PARAMETERS = ["sslmode", "application_name"];
export const CLIENT_NAME = "nightwell";
const CONNECT_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_DELAY_MS = 10_000;
const END_GRACE_MS = 2000;
const SQLSTATE = /^[0-9A-Z]{5}$/;
/** The only column types parsed; every other type reaches the caller as text. */
const PARSED_TYPES = new Set([16, 21, 23, 1002, 1009]);

export interface ConnectionTarget {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  tls: { servername: string | undefined } | null;
}

function invalid(message: string): never {
  throw new ConfigurationError(message);
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return invalid(
      "The connection string has an invalid percent-encoding; check its user, password, host and database.",
    );
  }
}

export function isLoopback(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "localhost" || lower === "::1" || /^127(\.\d{1,3}){3}$/.test(lower);
}

/**
 * Reads a postgres: or postgresql: URL. Errors never contain the string, the user, the password or
 * a parameter's name or value: a password with an unescaped `?` would otherwise turn into a name.
 */
export function parseConnectionString(text: string): ConnectionTarget {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return invalid(
      "The connection string is not a valid PostgreSQL URL (postgresql://host:port/database, with a user and a password).",
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return invalid("The connection string must start with postgres:// or postgresql://.");
  }
  let sslMode: SslMode | undefined;
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (!ALLOWED_PARAMETERS.includes(key)) {
      return invalid(
        "The connection string has a parameter that is not supported; only sslmode and application_name are accepted.",
      );
    }
    if (seen.has(key)) return invalid(`The connection string repeats the parameter '${key}'.`);
    seen.add(key);
    if (key === "sslmode") {
      const mode = SSL_MODES.find((candidate) => candidate === value);
      if (mode === undefined) return invalid("The connection string has an unknown sslmode value.");
      sslMode = mode;
    }
  }
  const decoded = decode(url.hostname).replace(/^\[(.*)\]$/, "$1");
  // A socket directory is a path, whose case is its own; a name is lower-cased and loses one final dot.
  const host = decoded.startsWith("/") ? decoded : decoded.toLowerCase().replace(/\.$/, "");
  if (host === "" || host.includes(",")) {
    return invalid("The connection string must name exactly one host.");
  }
  const user = decode(url.username);
  if (user === "") return invalid("The connection string has no user.");
  const rawDatabase = url.pathname.slice(1);
  if (rawDatabase.includes("/"))
    return invalid("The connection string has more than one path segment.");
  const port = url.port === "" ? 5432 : Number(url.port);
  if (!Number.isInteger(port) || port <= 0)
    return invalid("The connection string has an invalid port.");

  const unixSocket = host.startsWith("/");
  const loopback = isLoopback(host);
  if (!unixSocket && !loopback && sslMode !== undefined && PLAIN_MODES.includes(sslMode)) {
    return invalid(
      "A host that is not on this machine needs a verified TLS connection; remove the sslmode parameter or use require.",
    );
  }
  const wantsTls = sslMode === "require" || sslMode === "verify-ca" || sslMode === "verify-full";
  const tls = !unixSocket && (!loopback || wantsTls);
  return {
    host,
    port,
    user,
    password: decode(url.password),
    database: rawDatabase === "" ? user : decode(rawDatabase),
    tls: tls ? { servername: isIP(host) === 0 ? host : undefined } : null,
  };
}

// The driver's main module switches to its native binding when NODE_PG_FORCE_NATIVE is set, so the
// pure-JavaScript parts are loaded from their own files, which the driver's exports allow.
const driver = createRequire(import.meta.url);
const Client = driver("pg/lib/client.js") as typeof pg.Client;
const TypeOverrides = driver("pg/lib/type-overrides.js") as typeof pg.TypeOverrides;
const defaultTypes = new TypeOverrides();
const PgQuery = driver("pg/lib/query.js") as new (config: {
  text: string;
  values?: unknown[];
  rows?: number;
}) => pg.Submittable & {
  callback?: (error: Error | null | undefined, result: pg.QueryResult) => void;
  handlePortalSuspended(connection: { sync: () => void }): void;
  handleError(error: unknown, connection: { sync: () => void }): void;
};

/**
 * A query that asks the server for a bounded number of rows. The driver would fetch the next batch
 * when the portal is suspended; this one ends the exchange, so the rest of the result is not sent.
 */
class BoundedQuery extends PgQuery {
  override handlePortalSuspended(connection: { sync: () => void }): void {
    connection.sync();
  }

  /** The driver pipelines no sync for a row-limited query, so after a server error the server waits for one. */
  override handleError(error: unknown, connection: { sync: () => void }): void {
    if (isDatabaseError(error)) connection.sync();
    super.handleError(error, connection);
  }
}

/** A server error as the driver builds it from the wire; its class is not exported by a file of its own. */
function isDatabaseError(error: unknown): error is pg.DatabaseError {
  return error instanceof Error && error.constructor.name === "DatabaseError";
}

/** Parses the types the collector reads; everything else stays text so no value becomes an object. */
const types: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    PARSED_TYPES.has(oid)
      ? defaultTypes.getTypeParser(oid, format)
      : (value: string) => value) as pg.CustomTypesConfig["getTypeParser"],
};

/**
 * Gives every field the driver reads an explicit value, so no `PG*` variable and no password file
 * is consulted. The password is a function: an empty string is falsy to the driver, which would
 * then read the environment, and `null` makes it open the password file.
 */
export function clientConfig(target: ConnectionTarget, tls: TlsOptions = {}): pg.ClientConfig {
  const password = target.password;
  const ssl =
    target.tls === null
      ? false
      : {
          rejectUnauthorized: tls.verify !== false,
          ...(tls.ca === undefined ? {} : { ca: tls.ca }),
          ...(target.tls.servername === undefined ? {} : { servername: target.tls.servername }),
        };
  return {
    host: target.host,
    port: target.port,
    user: target.user,
    password: () => password,
    database: target.database,
    ssl,
    sslnegotiation: "postgres",
    application_name: CLIENT_NAME,
    fallback_application_name: CLIENT_NAME,
    options: "",
    client_encoding: "UTF8",
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEP_ALIVE_DELAY_MS,
    statement_timeout: false,
    lock_timeout: 0,
    idle_in_transaction_session_timeout: 0,
    query_timeout: QUERY_TIMEOUT_MS,
    types,
  };
}

interface ClientInternals {
  connectionParameters: Record<string, unknown>;
  connection: {
    stream: {
      destroy: () => void;
      destroyed: boolean;
      on: (event: string, handler: () => void) => void;
    };
  };
}

/** The driver reads `PGOPTIONS`, `PGREPLICATION` and `PGBINARY` whenever the value given is falsy; these three must stay empty. */
export function createClient(target: ConnectionTarget, tls: TlsOptions = {}): pg.Client {
  const client = new Client({ ...clientConfig(target, tls), binary: false } as pg.ClientConfig);
  const internals = client as unknown as ClientInternals & Record<string, unknown>;
  internals.connectionParameters["options"] = undefined;
  internals.connectionParameters["replication"] = undefined;
  internals.connectionParameters["binary"] = false;
  internals["replication"] = undefined;
  return client;
}

const TLS_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

const hostMatches = (globs: readonly string[], host: string): boolean =>
  globs.some((glob) => globMatches(glob.toLowerCase(), host));

/** What a connection error's hint is chosen by: the target and the pack's connection data. */
export interface HintContext {
  host: string;
  user: string;
  rules: ConnectionRules;
}

/** The first pack hint for this failure whose host glob matches and whose user test passes. */
function hintFor(failure: ConnectionFailure, context: HintContext): string | null {
  const hint = context.rules.hints.find(
    (candidate) =>
      candidate.failure === failure &&
      hostMatches(candidate.hosts, context.host) &&
      (candidate.user_not_matching === undefined ||
        !globMatches(candidate.user_not_matching, context.user)),
  );
  return hint?.message ?? null;
}

const FAILURE_SENTENCES: Readonly<Record<ConnectionFailure, string>> = {
  refused: "The database refused the connection; check the host and the port.",
  unresolved: "The database host name could not be resolved; check the host.",
  unreachable:
    "The database host could not be reached over the network; check the host and the network.",
  "timed-out":
    "The connection to the database timed out; check the host, the port and the network.",
  unauthorised: "The database rejected the credentials; check the user and the password.",
  "database-missing": "The database named in the connection string does not exist.",
  "certificate-chain":
    "The TLS certificate of the database could not be verified; check the host name and the certificate.",
  "no-tls": "The database does not offer TLS, which a host that is not on this machine requires.",
  other: "The connection to the database failed; check the connection string and the network.",
};

function failureOf(error: unknown): ConnectionFailure {
  const code = codeOf(error);
  if (code === "ECONNREFUSED") return "refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "unresolved";
  if (code === "ENETUNREACH" || code === "EHOSTUNREACH" || code === "EADDRNOTAVAIL") {
    return "unreachable";
  }
  if (code === "ETIMEDOUT" || (error instanceof Error && error.message === "timeout expired")) {
    return "timed-out";
  }
  if (code.startsWith("28")) return "unauthorised";
  if (code === "3D000") return "database-missing";
  if (TLS_CODES.has(code) || code.startsWith("ERR_SSL") || code.startsWith("ERR_TLS")) {
    return "certificate-chain";
  }
  if (error instanceof Error && error.message === "The server does not support SSL connections") {
    return "no-tls";
  }
  return "other";
}

/**
 * One fixed sentence per failure class, then the pack's hint for it when one applies; nothing from
 * the error, the server or the string.
 */
export function connectionError(error: unknown, context?: HintContext): ConnectionError {
  const failure = failureOf(error);
  return new ConnectionError(
    FAILURE_SENTENCES[failure],
    failure,
    context === undefined ? null : hintFor(failure, context),
  );
}

function sqlstateOf(error: pg.DatabaseError): string {
  return typeof error.code === "string" && SQLSTATE.test(error.code) ? error.code : "XX000";
}

function delay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    cancel: () => {
      clearTimeout(timer);
    },
  };
}

/** Refusals that need no network round trip: a placeholder password, and TLS verification off for a platform host. */
function refuseBeforeConnecting(
  target: ConnectionTarget,
  tls: TlsOptions,
  rules: ConnectionRules,
): void {
  if (rules.password_placeholders.includes(target.password)) {
    invalid(
      "The connection string still holds the placeholder password; replace it with the database password.",
    );
  }
  if (tls.verify === false && hostMatches(rules.platform_hosts, target.host)) {
    invalid(
      "TLS verification cannot be turned off for a hosted platform database; trust its certificate authority instead.",
    );
  }
}

/** A certificate authority or an opt-out is meaningless on a connection that does not use TLS. */
function refuseTlsWithoutTls(target: ConnectionTarget, tls: TlsOptions): void {
  if (target.tls === null && (tls.ca !== undefined || tls.verify === false)) {
    invalid(
      "TLS options were given, but this connection does not use TLS: a socket path never does, and a local host does only with sslmode=require or stronger. Drop the options or change the connection string.",
    );
  }
}

export async function openSession(
  connectionString: string,
  options: SessionOptions = {},
): Promise<Session> {
  const target = parseConnectionString(connectionString);
  const { signal, deadlineMs = DEADLINE_DEFAULT_MS, tls = {}, connection } = options;
  refuseTlsWithoutTls(target, tls);
  if (connection !== undefined) refuseBeforeConnecting(target, tls, connection);
  const context: HintContext | undefined =
    connection === undefined
      ? undefined
      : { host: target.host, user: target.user, rules: connection };
  const negotiated: TlsState =
    target.tls === null ? "none" : tls.verify === false ? "unverified" : "verified";
  if (signal?.aborted === true) throw new RuntimeError("The scan was cancelled.");

  let client: pg.Client;
  try {
    client = createClient(target, tls);
  } catch {
    throw new ConnectionError(
      "The database driver could not be started; reinstall nightwell.",
      "other",
    );
  }
  // A write to a socket that has already failed would otherwise surface as an uncaught exception.
  (client as unknown as ClientInternals).connection.stream.on("error", () => undefined);
  const state: { failure?: Error; shutdown?: Promise<void>; connected?: true } = {};
  let rejectInterrupted: (error: Error) => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => {
    rejectInterrupted = reject;
  });
  interrupted.catch(() => undefined);

  const failure = (): Error | undefined => state.failure;
  const close = (): Promise<void> => {
    state.shutdown ??= (async () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (state.connected === undefined) {
        // Nothing was negotiated, so there is nothing to end politely.
        (client as unknown as ClientInternals).connection.stream.destroy();
        return;
      }
      const progress = { ended: false };
      // `end` throws at once when the socket is already gone.
      const done = (async () => {
        try {
          if (!(client as unknown as ClientInternals).connection.stream.destroyed)
            await client.end();
        } catch {
          // Nothing is left to close.
        }
        progress.ended = true;
      })();
      const grace = delay(END_GRACE_MS);
      await Promise.race([done, grace.promise]);
      grace.cancel();
      if (!progress.ended) (client as unknown as ClientInternals).connection.stream.destroy();
    })();
    return state.shutdown;
  };
  const interrupt = (error: Error): Error => {
    if (state.failure !== undefined) return state.failure;
    state.failure = error;
    rejectInterrupted(error);
    void close();
    return error;
  };
  const onAbort = (): void => {
    interrupt(new RuntimeError("The scan was cancelled."));
  };
  const timer = setTimeout(() => {
    interrupt(
      new DeadlineError(
        "The scan did not finish before its deadline; raise the timeout or narrow the scan.",
      ),
    );
  }, deadlineMs);
  signal?.addEventListener("abort", onAbort, { once: true });
  // Without a listener, a connection that drops while idle would throw outside any try block.
  client.on("error", (error) => {
    interrupt(connectionError(error, context));
  });

  try {
    await Promise.race([client.connect(), interrupted]);
    state.connected = true;
  } catch (error) {
    const failure = interrupt(connectionError(error, context));
    await close();
    throw failure;
  }

  return {
    tls: negotiated,
    platformHost: connection !== undefined && hostMatches(connection.platform_hosts, target.host),
    async run(statement, params, maxRows) {
      const refused = failure();
      if (refused !== undefined) throw refused;
      const text = isShippedQuery(statement) ? statement.sql : statement;
      if (!isShippedQuery(statement) && !FIXED_STATEMENTS.has(text)) {
        throw new RuntimeError("A statement outside the fixed set was refused.");
      }
      try {
        // Never a `name`: a named statement is prepared on one server connection, which a
        // transaction-mode pooler may not hand back, so the scan sends unnamed statements only.
        const config = { text, ...(params === undefined ? {} : { values: [...params] }) };
        const pending =
          maxRows === undefined
            ? client.query(config)
            : new Promise<pg.QueryResult>((resolve, reject) => {
                const bounded = new BoundedQuery({ ...config, rows: maxRows });
                bounded.callback = (error, result) => {
                  if (error === null || error === undefined) resolve(result);
                  else reject(error);
                };
                client.query(bounded);
              });
        const result = await Promise.race([pending, interrupted]);
        return result.rows as Row[];
      } catch (error) {
        const earlier = failure();
        if (earlier !== undefined) throw earlier;
        if (isDatabaseError(error)) throw new StatementFailure(sqlstateOf(error));
        throw interrupt(connectionError(error, context));
      }
    },
    close,
  };
}
