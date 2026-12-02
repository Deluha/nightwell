import { createRequire } from "node:module";
import { isIP } from "node:net";
import type pg from "pg";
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
  /** Sends one statement of the fixed set, or one shipped query, and returns its rows. */
  run: (statement: string | ShippedQuery, params?: readonly unknown[]) => Promise<Row[]>;
  /** Idempotent; always call it in `finally`. */
  close: () => Promise<void>;
}

export interface SessionOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
}

const SSL_MODES = ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"] as const;
type SslMode = (typeof SSL_MODES)[number];
const PLAIN_MODES: readonly SslMode[] = ["disable", "allow", "prefer"];
const ALLOWED_PARAMETERS = ["sslmode", "application_name"];
const CLIENT_NAME = "nightwell";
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
  const host = decode(url.hostname).replace(/^\[(.*)\]$/, "$1");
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
export function clientConfig(target: ConnectionTarget): pg.ClientConfig {
  const password = target.password;
  return {
    host: target.host,
    port: target.port,
    user: target.user,
    password: () => password,
    database: target.database,
    ssl:
      target.tls === null
        ? false
        : target.tls.servername === undefined
          ? { rejectUnauthorized: true }
          : { rejectUnauthorized: true, servername: target.tls.servername },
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
export function createClient(target: ConnectionTarget): pg.Client {
  const client = new Client({ ...clientConfig(target), binary: false } as pg.ClientConfig);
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

/** One fixed sentence per failure class; nothing from the error, the server or the string. */
export function connectionError(error: unknown): ConnectionError {
  const code = codeOf(error);
  let message =
    "The connection to the database failed; check the connection string and the network.";
  if (code === "ECONNREFUSED") {
    message = "The database refused the connection; check the host and the port.";
  } else if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    message = "The database host name could not be resolved; check the host.";
  } else if (
    code === "ETIMEDOUT" ||
    (error instanceof Error && error.message === "timeout expired")
  ) {
    message = "The connection to the database timed out; check the host, the port and the network.";
  } else if (code === "28P01" || code.startsWith("28")) {
    message = "The database rejected the credentials; check the user and the password.";
  } else if (code === "3D000") {
    message = "The database named in the connection string does not exist.";
  } else if (TLS_CODES.has(code) || code.startsWith("ERR_SSL") || code.startsWith("ERR_TLS")) {
    message =
      "The TLS certificate of the database could not be verified; check the host name and the certificate.";
  } else if (
    error instanceof Error &&
    error.message === "The server does not support SSL connections"
  ) {
    message = "The database does not offer TLS, which a host that is not on this machine requires.";
  }
  return new ConnectionError(message);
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

export async function openSession(
  connectionString: string,
  options: SessionOptions = {},
): Promise<Session> {
  const target = parseConnectionString(connectionString);
  const { signal, deadlineMs = DEADLINE_DEFAULT_MS } = options;
  if (signal?.aborted === true) throw new RuntimeError("The scan was cancelled.");

  let client: pg.Client;
  try {
    client = createClient(target);
  } catch {
    throw new ConnectionError("The database driver could not be started; reinstall nightwell.");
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
    interrupt(connectionError(error));
  });

  try {
    await Promise.race([client.connect(), interrupted]);
    state.connected = true;
  } catch (error) {
    const failure = interrupt(connectionError(error));
    await close();
    throw failure;
  }

  return {
    async run(statement, params) {
      const refused = failure();
      if (refused !== undefined) throw refused;
      const text = isShippedQuery(statement) ? statement.sql : statement;
      if (!isShippedQuery(statement) && !FIXED_STATEMENTS.has(text)) {
        throw new RuntimeError("A statement outside the fixed set was refused.");
      }
      try {
        const result = await Promise.race([
          client.query({ text, ...(params === undefined ? {} : { values: [...params] }) }),
          interrupted,
        ]);
        return result.rows as Row[];
      } catch (error) {
        const earlier = failure();
        if (earlier !== undefined) throw earlier;
        if (isDatabaseError(error)) throw new StatementFailure(sqlstateOf(error));
        throw interrupt(connectionError(error));
      }
    },
    close,
  };
}
