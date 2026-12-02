import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  clientConfig,
  connectionError,
  createClient,
  isLoopback,
  openSession,
  parseConnectionString,
} from "../../src/collect/connection.ts";
import { ConfigurationError, ConnectionError, RuntimeError } from "../../src/model/errors.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const PASSWORD = "p@ss/w0rd:SECRET#1";
const encoded = encodeURIComponent(PASSWORD);
const url = (rest = "db.example.com/app", auth = `zquser:${encoded}@`) =>
  `postgresql://${auth}${rest}`;

function messageOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    return (error as Error).message;
  }
  throw new Error("expected an error");
}

describe("parsing a connection string", () => {
  test("reads the parts and decodes the user and password", () => {
    const target = parseConnectionString(
      "postgres://my%20user:p%40ss%2Fw%3Ard@db.example.com:6543/my%20db?sslmode=verify-full&application_name=x",
    );
    expect(target).toMatchObject({
      host: "db.example.com",
      port: 6543,
      user: "my user",
      password: "p@ss/w:rd",
      database: "my db",
      tls: { servername: "db.example.com" },
    });
  });

  test("defaults: port 5432, database is the user, empty password", () => {
    expect(parseConnectionString("postgresql://app@db.example.com")).toMatchObject({
      port: 5432,
      database: "app",
      password: "",
    });
  });

  test("an IPv6 loopback host and a unix socket path", () => {
    expect(parseConnectionString("postgresql://app@[::1]:5433/d")).toMatchObject({
      host: "::1",
      port: 5433,
      tls: null,
    });
    expect(parseConnectionString("postgresql://app@%2Fvar%2Frun%2Fpostgresql/d")).toMatchObject({
      host: "/var/run/postgresql",
      tls: null,
    });
  });

  test("loopback hosts", () => {
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1"]) {
      expect(isLoopback(host)).toBe(true);
    }
    for (const host of ["db.example.com", "10.0.0.1", "localhost.example.com", "128.0.0.1"]) {
      expect(isLoopback(host)).toBe(false);
    }
  });

  test("TLS: required and verified off this machine, optional on loopback", () => {
    expect(parseConnectionString(url()).tls).toEqual({ servername: "db.example.com" });
    expect(parseConnectionString(url("10.1.2.3/app")).tls).toEqual({ servername: undefined });
    for (const mode of ["require", "verify-ca", "verify-full"]) {
      expect(parseConnectionString(url(`db.example.com/app?sslmode=${mode}`)).tls).not.toBeNull();
      expect(
        parseConnectionString(`postgresql://u@localhost/d?sslmode=${mode}`).tls,
      ).not.toBeNull();
    }
    for (const mode of ["disable", "allow", "prefer"]) {
      expect(() => parseConnectionString(url(`db.example.com/app?sslmode=${mode}`))).toThrow(
        ConfigurationError,
      );
      expect(parseConnectionString(`postgresql://u@127.0.0.1/d?sslmode=${mode}`).tls).toBeNull();
    }
    expect(parseConnectionString("postgresql://u@localhost/d").tls).toBeNull();
  });

  test("the TLS configuration verifies the certificate and names the host", () => {
    const config = clientConfig(parseConnectionString(url()));
    expect(config.ssl).toEqual({ rejectUnauthorized: true, servername: "db.example.com" });
    expect(clientConfig(parseConnectionString(url("10.1.2.3/app"))).ssl).toEqual({
      rejectUnauthorized: true,
    });
    expect(clientConfig(parseConnectionString("postgresql://u@localhost/d")).ssl).toBe(false);
  });

  test("an unsupported parameter gets one fixed sentence: no name, no value", () => {
    const sentence =
      "The connection string has a parameter that is not supported; only sslmode and application_name are accepted.";
    for (const query of ["options=VALUE-SECRET", "bad%0Aname=x", `${"n".repeat(500)}=1`]) {
      const message = messageOf(() => parseConnectionString(url(`db.example.com/app?${query}`)));
      expect(message).toBe(sentence);
    }
  });

  test("a password with an unescaped question mark does not leak through the parameter's name", () => {
    // The URL reads `app:p@ss?wordTail@db.example.com/postgres` as host `ss` and a parameter named
    // `wordTail@db.example.com/postgres`.
    const message = messageOf(() =>
      parseConnectionString(url("ss?wordTail@db.example.com/postgres", "app:p@")),
    );
    expect(message).not.toContain("wordTail");
    expect(message).not.toContain("db.example");
    expect(message).not.toContain("postgres");
  });

  test("errors never contain the password, the user or the string", () => {
    const hostile = [
      `postgresql://zquser:${encoded}@/d`,
      `postgresql://:${encoded}@db.example.com/d`,
      `postgresql://zquser:${encoded}@db.example.com:99999/d`,
      `postgresql://zquser:${encoded}@db.example.com/a/b`,
      `postgresql://zquser:${encoded}@h1,h2/d`,
      `postgresql://zquser:${encoded}@db.example.com/d?sslmode=bogus`,
      `postgresql://zquser:${encoded}@db.example.com/d?sslmode=require&sslmode=require`,
      `postgresql://zquser:${encoded}@db.example.com/d?sslmode=prefer`,
      `postgresql://zquser:${encoded}@db.example.com/d?host=elsewhere`,
      `postgresql://zquser:${encoded}@db.example.com:0/d`,
      `postgresql://zquser:${encoded}@db.example.com/%E0%A4%A`,
      `mysql://zquser:${encoded}@db.example.com/d`,
      `not a url with ${PASSWORD}`,
      "",
    ];
    for (const text of hostile) {
      const message = messageOf(() => parseConnectionString(text));
      for (const secret of [PASSWORD, encoded, "SECRET", "zquser", "db.example.com"]) {
        expect(message).not.toContain(secret);
      }
    }
  });
});

const SENTINEL = "NWSENTINEL";
const PG_VARIABLES = [
  "PGHOST",
  "PGUSER",
  "PGPASSWORD",
  "PGDATABASE",
  "PGOPTIONS",
  "PGSSLMODE",
  "PGAPPNAME",
  "PGPASSFILE",
  "PGSSLNEGOTIATION",
  "PGREPLICATION",
  "PGBINARY",
  "PGCLIENT_ENCODING",
  "PGSERVICE",
  "PGSSLCERT",
  "PGSSLKEY",
  "PGSSLROOTCERT",
  "PGSTATEMENT_TIMEOUT",
  "PGLOCK_TIMEOUT",
  "PGQUERY_TIMEOUT",
  "PGFALLBACK_APPLICATION_NAME",
  "PGIDLE_IN_TRANSACTION_SESSION_TIMEOUT",
  "PGTARGETSESSIONATTRS",
  "USER",
] as const;

function stubEnvironment(): void {
  for (const name of PG_VARIABLES) vi.stubEnv(name, `${SENTINEL}_${name}`);
  vi.stubEnv("PGPORT", "61234");
  vi.stubEnv("PGCONNECT_TIMEOUT", "987");
  vi.stubEnv("PGSSLMODE", "no-verify");
}

function everyValue(object: object, seen = new Set<unknown>()): string[] {
  if (seen.has(object)) return [];
  seen.add(object);
  const out: string[] = [];
  for (const key of Object.getOwnPropertyNames(object)) {
    const value = (object as Record<string, unknown>)[key];
    if (typeof value === "string") out.push(value);
    else if (typeof value === "number") out.push(String(value));
    else if (
      typeof value === "object" &&
      value !== null &&
      key !== "connection" &&
      key !== "_types"
    ) {
      out.push(...everyValue(value, seen));
    }
  }
  return out;
}

describe("the driver reads no PG variable and no password file", () => {
  const onNetwork = "postgresql://app:pw@db.example.com:5444/app";
  const onLoopback = "postgresql://app:pw@127.0.0.1:5444/app";

  test("every PG variable set to a sentinel leaves the client untouched", () => {
    stubEnvironment();
    for (const text of [onNetwork, onLoopback, "postgresql://app@db.example.com/app"]) {
      const client = createClient(parseConnectionString(text));
      const values = everyValue(client);
      for (const value of values) {
        expect(value).not.toContain(SENTINEL);
        expect(value).not.toBe("61234");
        expect(value).not.toBe("987");
      }
      expect(client.port).toBe(5444 === client.port ? 5444 : 5432);
      const parameters = (client as unknown as { connectionParameters: Record<string, unknown> })
        .connectionParameters;
      expect(parameters["user"]).toBe("app");
      expect(parameters["host"]).toBe(
        "db.example.com" === parameters["host"] ? "db.example.com" : "127.0.0.1",
      );
      expect(parameters["application_name"]).toBe("nightwell");
      expect(parameters["options"]).toBeUndefined();
      expect(parameters["replication"]).toBeUndefined();
      expect(parameters["binary"]).toBe(false);
      expect(parameters["sslnegotiation"]).toBe("postgres");
      expect(parameters["connect_timeout"]).toBe(10);
      expect(parameters["client_encoding"]).toBe("UTF8");
    }
    const loopback = createClient(parseConnectionString(onLoopback));
    expect(loopback.ssl).toBe(false);
    const remote = createClient(parseConnectionString(onNetwork));
    expect(remote.ssl).toEqual({ rejectUnauthorized: true, servername: "db.example.com" });
  });

  test("the startup message carries no option, replication or timeout from the environment", () => {
    stubEnvironment();
    const client = createClient(parseConnectionString(onNetwork));
    const startup = (
      client as unknown as { getStartupConf: () => Record<string, string> }
    ).getStartupConf();
    expect(startup).toEqual({
      user: "app",
      database: "app",
      application_name: "nightwell",
    });
  });

  test("the password file is never opened, with or without a password in the string", async () => {
    stubEnvironment();
    const stat = vi.spyOn(fs, "stat");
    const open = vi.spyOn(fs, "createReadStream");
    for (const [text, expected] of [
      [onNetwork, "pw"],
      ["postgresql://app@db.example.com/app", ""],
    ] as const) {
      const client = createClient(parseConnectionString(text));
      const asked = await new Promise<string>((resolve, reject) => {
        const internals = client as unknown as {
          _getPassword: (done: () => void) => void;
          password: string;
          connection: { on: (event: string, handler: (error: Error) => void) => void };
        };
        internals.connection.on("error", reject);
        internals._getPassword(() => {
          resolve(internals.password);
        });
      });
      expect(asked).toBe(expected);
    }
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  test("a process with NODE_PG_FORCE_NATIVE set still gets the JavaScript client, and opens no socket", () => {
    const module = pathToFileURL(resolve("src/collect/connection.ts")).href;
    const script = `
      import { createRequire } from "node:module";
      const { createClient, parseConnectionString } = await import(${JSON.stringify(module)});
      const require = createRequire(import.meta.url);
      const client = createClient(parseConnectionString("postgresql://app@127.0.0.1:1/d"));
      const loaded = Object.keys(require.cache);
      console.log(JSON.stringify({
        isJavaScriptClient: client instanceof require("pg/lib/client.js"),
        hasStream: typeof client.connection?.stream === "object",
        native: loaded.some((file) => /pg[\\/-]native/.test(file)),
        socketOpened: client.connection?.stream?.connecting === true || client.connection?.stream?.remoteAddress !== undefined,
      }));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", NODE_PG_FORCE_NATIVE: "1" },
    });
    expect(JSON.parse(output)).toEqual({
      isJavaScriptClient: true,
      hasStream: true,
      native: false,
      socketOpened: false,
    });
  });

  test("why: the driver's main module would switch to the native binding", () => {
    const attempt = spawnSync(process.execPath, ["-e", 'require("pg")'], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", NODE_PG_FORCE_NATIVE: "1" },
    });
    expect(attempt.status).not.toBe(0);
  });

  test("why: an empty string password would have sent the driver to the environment", () => {
    stubEnvironment();
    const client = new pg.Client({
      host: "h",
      user: "u",
      database: "d",
      password: "",
      ssl: false,
      sslnegotiation: "postgres",
    });
    expect((client as unknown as { password: string }).password).toBe(`${SENTINEL}_PGPASSWORD`);
  });

  test("every field the driver reads has an explicit value", () => {
    const config = clientConfig(parseConnectionString(onNetwork));
    for (const key of [
      "host",
      "port",
      "user",
      "password",
      "database",
      "ssl",
      "sslnegotiation",
      "application_name",
      "fallback_application_name",
      "options",
      "client_encoding",
      "connectionTimeoutMillis",
      "keepAlive",
      "statement_timeout",
      "lock_timeout",
      "idle_in_transaction_session_timeout",
      "query_timeout",
      "types",
    ]) {
      expect(config, key).toHaveProperty(key);
    }
    expect(typeof config.password).toBe("function");
    expect(config.statement_timeout).toBe(false);
  });

  test("the column types: booleans, small integers and text arrays are parsed, the rest stays text", () => {
    const parsers = clientConfig(parseConnectionString(onNetwork)).types as unknown as {
      getTypeParser: (oid: number, format: string) => (value: string) => unknown;
    };
    const parse = (oid: number, value: string): unknown =>
      parsers.getTypeParser(oid, "text")(value);
    expect(parse(16, "t")).toBe(true);
    expect(parse(23, "42")).toBe(42);
    expect(parse(1009, "{a,b}")).toEqual(["a", "b"]);
    expect(parse(20, "123456789012")).toBe("123456789012");
    expect(parse(114, '{"a":1}')).toBe('{"a":1}');
    expect(parse(1114, "2026-01-01 00:00:00")).toBe("2026-01-01 00:00:00");
  });
});

describe("failures map to fixed wording", () => {
  const SECRETS = ["SECRETUSER", "SECRETHOST", "server said SECRETTEXT"];
  test.each([
    ["ECONNREFUSED", "refused"],
    ["ENOTFOUND", "resolved"],
    ["EAI_AGAIN", "resolved"],
    ["ETIMEDOUT", "timed out"],
    ["28P01", "credentials"],
    ["28000", "credentials"],
    ["3D000", "does not exist"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "TLS certificate"],
    ["CERT_HAS_EXPIRED", "TLS certificate"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "TLS certificate"],
    ["ERR_SSL_WRONG_VERSION_NUMBER", "TLS certificate"],
    ["XX000", "failed"],
  ])("%s", (code, fragment) => {
    const error = connectionError(Object.assign(new Error(SECRETS.join(" ")), { code }));
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.message).toContain(fragment);
    for (const secret of SECRETS) expect(error.message).not.toContain(secret);
  });

  test("messages from the driver itself", () => {
    expect(connectionError(new Error("timeout expired")).message).toContain("timed out");
    expect(
      connectionError(new Error("The server does not support SSL connections")).message,
    ).toContain("TLS");
    expect(connectionError("anything").message).toContain("failed");
  });
});

describe("opening a session", () => {
  test("a bad connection string is refused before any socket", async () => {
    await expect(openSession("nope")).rejects.toBeInstanceOf(ConfigurationError);
  });

  test("an already aborted signal is refused", async () => {
    await expect(
      openSession("postgresql://u@localhost/d", { signal: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(RuntimeError);
  });

  test("the offline harness blocks the socket, which reads as a connection error without the string", async () => {
    const attempt = openSession("postgresql://SECRETUSER:SECRETPW@127.0.0.1:1/d");
    await expect(attempt).rejects.toBeInstanceOf(ConnectionError);
    const error: unknown = await attempt.catch((caught: unknown) => caught);
    expect((error as Error).message).not.toContain("SECRET");
  });
});
