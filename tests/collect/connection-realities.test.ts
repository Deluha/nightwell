import { createRequire } from "node:module";
import net from "node:net";
import type pg from "pg";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  clientConfig,
  connectionError,
  openSession,
  parseConnectionString,
  type HintContext,
} from "../../src/collect/connection.ts";
import { loadQueries } from "../../src/collect/queries.ts";
import { PREAMBLE } from "../../src/collect/statements.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { CONNECTION_FAILURES } from "../../src/model/enumerations.ts";
import { ConfigurationError, ConnectionError } from "../../src/model/errors.ts";
import type { ConnectionRules } from "../../src/model/rule.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const SECRETS = ["SECRETUSER", "SECRETHOST", "server said SECRETTEXT", "SECRETPW"];
const errorWith = (code: string): Error => Object.assign(new Error(SECRETS.join(" ")), { code });

describe("each failure has a class and a fixed sentence", () => {
  test.each([
    ["ECONNREFUSED", "refused"],
    ["ENOTFOUND", "unresolved"],
    ["EAI_AGAIN", "unresolved"],
    ["ENETUNREACH", "unreachable"],
    ["EHOSTUNREACH", "unreachable"],
    ["EADDRNOTAVAIL", "unreachable"],
    ["ETIMEDOUT", "timed-out"],
    ["28P01", "unauthorised"],
    ["28000", "unauthorised"],
    ["3D000", "database-missing"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "certificate-chain"],
    ["SELF_SIGNED_CERT_IN_CHAIN", "certificate-chain"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "certificate-chain"],
    ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "certificate-chain"],
    ["CERT_HAS_EXPIRED", "certificate-chain"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "certificate-chain"],
    ["XX000", "other"],
  ] as const)("%s is %s", (code, failure) => {
    const error = connectionError(errorWith(code));
    expect(error.failure).toBe(failure);
    expect(error.hint).toBeNull();
    for (const secret of SECRETS) expect(error.message).not.toContain(secret);
  });

  test("the driver's own messages", () => {
    expect(connectionError(new Error("timeout expired")).failure).toBe("timed-out");
    expect(connectionError(new Error("The server does not support SSL connections")).failure).toBe(
      "no-tls",
    );
    expect(connectionError("anything").failure).toBe("other");
  });

  test("every class has its own sentence", () => {
    const codes = [
      "ECONNREFUSED",
      "ENOTFOUND",
      "ENETUNREACH",
      "ETIMEDOUT",
      "28P01",
      "3D000",
      "CERT_HAS_EXPIRED",
      "XX000",
    ];
    const messages = codes.map((code) => connectionError(errorWith(code)).message);
    expect(new Set(messages).size).toBe(codes.length);
    expect(CONNECTION_FAILURES).toHaveLength(9);
  });
});

const RULES: ConnectionRules = {
  password_placeholders: ["[PLACEHOLDER]"],
  platform_hosts: ["*.platform.test"],
  hints: [
    {
      failure: "unauthorised",
      hosts: ["*.pool.platform.test"],
      user_not_matching: "*.*",
      message: "HINT-USER",
    },
    { failure: "unreachable", hosts: ["db.*.platform.test"], message: "HINT-NET" },
  ],
};
const context = (host: string, user = "role"): HintContext => ({ host, user, rules: RULES });

describe("hints from the pack", () => {
  test("a matching host and a user that does not match the glob gives the hint", () => {
    const error = connectionError(errorWith("28P01"), context("a.pool.platform.test"));
    expect(error.hint).toBe("HINT-USER");
    expect(error.message.endsWith(" HINT-USER")).toBe(true);
    expect(error.failure).toBe("unauthorised");
  });

  test("a user that matches user_not_matching gets none", () => {
    expect(
      connectionError(errorWith("28P01"), context("a.pool.platform.test", "role.ref")).hint,
    ).toBeNull();
  });

  test("hosts compare case-insensitively", () => {
    const { host } = parseConnectionString("postgresql://u:pw@DB.Ref.Platform.TEST./d");
    expect(connectionError(errorWith("ENETUNREACH"), context(host)).hint).toBe("HINT-NET");
  });

  test("another host, another failure, or no context gives none", () => {
    expect(connectionError(errorWith("28P01"), context("other.example.com")).hint).toBeNull();
    expect(
      connectionError(errorWith("ECONNREFUSED"), context("db.ref.platform.test")).hint,
    ).toBeNull();
    expect(connectionError(errorWith("ENETUNREACH")).hint).toBeNull();
  });

  test("the message holds only the fixed sentence and the hint, never host, user or password", () => {
    const host = "db.SECRETHOST.platform.test";
    const error = connectionError(errorWith("ENETUNREACH"), {
      host,
      user: "SECRETUSER",
      rules: RULES,
    });
    expect(error.message).toContain("HINT-NET");
    for (const secret of [...SECRETS, host]) expect(error.message).not.toContain(secret);
  });

  test("the built-in pack's hints are chosen for the hosts they name", () => {
    const rules = loadRulePack().manifest.platform.connection;
    const pooler = connectionError(errorWith("28P01"), {
      host: "aws-0-eu.pooler.supabase.com",
      user: "postgres",
      rules,
    });
    expect(pooler.hint).toContain("user name");
    const mine = { host: "db.example.supabase.co", user: "postgres", rules };
    expect(connectionError(errorWith("ENETUNREACH"), mine).hint).toContain("IPv6");
    expect(connectionError(errorWith("CERT_HAS_EXPIRED"), mine).hint).toContain("--ssl-ca");
    expect(connectionError(errorWith("CERT_HAS_EXPIRED"), mine).hint).toContain(
      "Supabase CA certificate",
    );
    expect(
      connectionError(errorWith("CERT_HAS_EXPIRED"), { ...mine, host: "db.example.com" }).hint,
    ).toBeNull();
  });

  test("an unresolved direct host gets the IPv6 hint; another host does not", () => {
    const rules = loadRulePack().manifest.platform.connection;
    const mine = { host: "db.example.supabase.co", user: "postgres", rules };
    expect(connectionError(errorWith("ENOTFOUND"), mine).hint).toContain("IPv6");
    expect(connectionError(errorWith("ENOTFOUND"), { ...mine, host: "db.example.com" }).hint).toBe(
      null,
    );
  });

  test("a pooler failure of class other gets the user-name hint for a bare user only", () => {
    const rules = loadRulePack().manifest.platform.connection;
    const host = "aws-0-eu.pooler.supabase.com";
    const bare = connectionError(errorWith("XX000"), { host, user: "postgres", rules });
    expect(bare.failure).toBe("other");
    expect(bare.hint).toContain("postgres.<project-ref>");
    expect(
      connectionError(errorWith("XX000"), { host, user: "postgres.abcdef", rules }).hint,
    ).toBeNull();
  });

  test("a trailing dot and capitals in the host change neither hint nor refusal", async () => {
    const rules = loadRulePack().manifest.platform.connection;
    const target = parseConnectionString("postgresql://postgres@AWS-0-EU.pooler.supabase.com./d");
    expect(target.host).toBe("aws-0-eu.pooler.supabase.com");
    const error = connectionError(errorWith("XX000"), {
      host: target.host,
      user: target.user,
      rules,
    });
    expect(error.hint).toContain("postgres.<project-ref>");
    const attempt = openSession("postgresql://postgres.ref@db.abc.supabase.co./postgres", {
      connection: rules,
      tls: { verify: false },
    });
    await expect(attempt).rejects.toBeInstanceOf(ConfigurationError);
    await expect(attempt).rejects.toThrow("cannot be turned off");
  });
});

describe("refusals before any connection", () => {
  test("the placeholder password is a configuration error and no socket is opened", async () => {
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    const attempt = openSession("postgresql://u:pw@db.example.com/d", {
      connection: { ...RULES, password_placeholders: ["pw"] },
    });
    await expect(attempt).rejects.toBeInstanceOf(ConfigurationError);
    await expect(attempt).rejects.toThrow("placeholder password");
    expect(connect).not.toHaveBeenCalled();
    const message = ((await attempt.catch((caught: unknown) => caught)) as Error).message;
    expect(message).not.toContain("db.example.com");
  });

  test("a certificate authority or verification off is refused when the connection has no TLS", async () => {
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    for (const tls of [{ ca: "PEM" }, { verify: false }]) {
      for (const connection of [undefined, RULES]) {
        const attempt = openSession("postgresql://u:pw@127.0.0.1:1/d", {
          tls,
          ...(connection === undefined ? {} : { connection }),
        });
        await expect(attempt).rejects.toBeInstanceOf(ConfigurationError);
        await expect(attempt).rejects.toThrow("does not use TLS");
      }
    }
    // A socket path never uses TLS, whatever sslmode says; the message must not promise otherwise.
    const socket = openSession("postgresql://u:pw@%2Fvar%2Frun%2Fpg/d?sslmode=require", {
      tls: { ca: "PEM" },
    });
    await expect(socket).rejects.toThrow("a socket path never does");
    expect(connect).not.toHaveBeenCalled();
  });

  test("verification off is refused for a platform host, without naming it", async () => {
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    const attempt = openSession("postgresql://u:pw@db.SECRETHOST.platform.test/d", {
      connection: RULES,
      tls: { verify: false },
    });
    await expect(attempt).rejects.toBeInstanceOf(ConfigurationError);
    const message = ((await attempt.catch((caught: unknown) => caught)) as Error).message;
    expect(message).not.toContain("SECRETHOST");
    expect(connect).not.toHaveBeenCalled();
  });

  test("verification off is not refused for another host", async () => {
    const attempt = openSession("postgresql://u:pw@db.example.com/d", {
      connection: RULES,
      tls: { verify: false },
    });
    // The offline harness stops the socket: a connection error means the refusals let it pass.
    await expect(attempt).rejects.toBeInstanceOf(ConnectionError);
  });
});

describe("the host is normalised once", () => {
  test("lower case, one trailing dot removed, a socket path untouched", () => {
    expect(parseConnectionString("postgresql://u:pw@Db.Example.COM./d").host).toBe(
      "db.example.com",
    );
    expect(parseConnectionString("postgresql://u:pw@db.example.com../d").host).toBe(
      "db.example.com.",
    );
    expect(parseConnectionString("postgresql://u:pw@%2Fvar%2FRun%2Fpg/d").host).toBe("/var/Run/pg");
  });
});

describe("TLS options in the client configuration", () => {
  const remote = parseConnectionString("postgresql://u:pw@db.example.com/d");
  const local = parseConnectionString("postgresql://u:pw@127.0.0.1/d");

  test("the default verifies; a CA is added; verify false turns verification off", () => {
    expect(clientConfig(remote).ssl).toMatchObject({ rejectUnauthorized: true });
    expect(clientConfig(remote, { ca: "PEM" }).ssl).toMatchObject({
      rejectUnauthorized: true,
      ca: "PEM",
      servername: "db.example.com",
    });
    expect(clientConfig(remote, { verify: false }).ssl).toMatchObject({
      rejectUnauthorized: false,
    });
  });

  test("verify false changes nothing on a connection without TLS", () => {
    expect(clientConfig(local, { verify: false, ca: "PEM" }).ssl).toBe(false);
  });
});

describe("no named statement", () => {
  const driver = createRequire(import.meta.url);
  const Client = driver("pg/lib/client.js") as typeof pg.Client;

  test("every statement the session sends is unnamed", async () => {
    const configs: unknown[] = [];
    vi.spyOn(Client.prototype, "connect").mockImplementation(() => Promise.resolve() as never);
    vi.spyOn(Client.prototype, "end").mockImplementation(() => Promise.resolve() as never);
    vi.spyOn(Client.prototype, "query").mockImplementation((config: unknown) => {
      configs.push(config);
      return Promise.resolve({ rows: [] }) as never;
    });

    const session = await openSession("postgresql://u:pw@127.0.0.1/d");
    for (const statement of PREAMBLE) await session.run(statement);
    for (const query of loadQueries()) {
      await session.run(query, query.page === "single" ? undefined : ["0", 10]);
    }
    await session.close();

    expect(configs.length).toBeGreaterThan(PREAMBLE.length);
    for (const config of configs) {
      expect(config).not.toHaveProperty("name");
      expect(config).toHaveProperty("text");
    }
  });
});

describe("the platform host flag of a session", () => {
  const driver = createRequire(import.meta.url);
  const Client = driver("pg/lib/client.js") as typeof pg.Client;

  const opened = async (host: string, connection?: ConnectionRules): Promise<boolean> => {
    vi.spyOn(Client.prototype, "connect").mockImplementation(() => Promise.resolve() as never);
    vi.spyOn(Client.prototype, "end").mockImplementation(() => Promise.resolve() as never);
    const session = await openSession(`postgresql://u:pw@${host}/d`, {
      ...(connection === undefined ? {} : { connection }),
    });
    await session.close();
    return session.platformHost;
  };

  test("true when the host matches one of the pack's platform hosts", async () => {
    expect(await opened("db.abc.platform.test", RULES)).toBe(true);
  });

  test("false when it does not match, and false without connection rules", async () => {
    expect(await opened("db.example.com", RULES)).toBe(false);
    expect(await opened("db.abc.platform.test")).toBe(false);
  });
});
