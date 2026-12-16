// Live: needs the fixture started with its transaction-mode pooler (`npm run fixture:start --
// --with-pooler`) and NIGHTWELL_LIVE=1. Without a reachable pooler the tests are skipped.
import net from "node:net";
import { describe, expect, test } from "vitest";
import { collectSnapshot, type CollectOptions } from "../../src/collect/collect.ts";
import { ConnectionError } from "../../src/model/errors.ts";
import { compareSnapshots } from "../../src/collect/snapshot.ts";
import { loadQueries } from "../../src/collect/queries.ts";
import { FIXTURE_DATABASE_URL, FIXTURE_POOLER_URL } from "./fixture-url.ts";

const LIVE = process.env["NIGHTWELL_LIVE"] === "1";

function reachable(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname, port: Number(port), timeout: 2000 });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    for (const event of ["error", "timeout"]) {
      socket.once(event, () => {
        socket.destroy();
        resolve(false);
      });
    }
  });
}

const poolerUp = LIVE && (await reachable(FIXTURE_POOLER_URL));

const base: Omit<CollectOptions, "connectionString"> = {
  keptStrings: { exact: [], prefix: [] },
  roleNames: ["anon", "authenticated"],
  keptSettingValues: [],
  toolVersion: "0.0.0-test",
};

describe.skipIf(!poolerUp)("collecting through the transaction-mode pooler", () => {
  test("every query completes and the snapshot equals the direct one", async () => {
    const pooled = await collectSnapshot({ ...base, connectionString: FIXTURE_POOLER_URL });
    const direct = await collectSnapshot({ ...base, connectionString: FIXTURE_DATABASE_URL });

    expect(pooled.coverage.map((entry) => entry.query)).toEqual(
      loadQueries()
        .map((query) => query.name)
        .filter((name) => name !== "relation-check"),
    );
    expect(pooled.coverage.filter((entry) => entry.status !== "complete")).toEqual([]);
    // The preamble's SET LOCALs, the transaction timeout among them on this server, must have run
    // inside one transaction for the read-only scan to finish the same way on both paths.
    expect(pooled.header.server_version_num).toBeGreaterThanOrEqual(170000);
    expect(compareSnapshots(pooled, direct)).toBe(true);
    expect(pooled.header.tls).toBe("none");
  }, 120_000);
});

describe.skipIf(!poolerUp)("the pooler's answer to a bare user name", () => {
  test("is a connection error whose class is observed", async () => {
    const url = new URL(FIXTURE_POOLER_URL);
    url.username = "postgres";
    const error = await collectSnapshot({ ...base, connectionString: url.href }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ConnectionError);
    // Supavisor answers an unknown tenant or user with SQLSTATE XX000, which is class other.
    expect((error as ConnectionError).failure).toBe("other");
  }, 30_000);
});
