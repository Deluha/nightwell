// The PostgreSQL major of the running fixture, for the live tests that belong to one variant.
import pg from "pg";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { SNAPSHOT_MAJORS } from "./paths.ts";

/** The live tests run: NIGHTWELL_LIVE=1. */
export const LIVE = process.env["NIGHTWELL_LIVE"] === "1";

/** The server's major version; a connection error is thrown, never turned into a skip. */
export async function runningMajor(url: string = FIXTURE_DATABASE_URL): Promise<number> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query<{ n: string }>(
      "select current_setting('server_version_num') as n",
    );
    return Math.floor(Number(result.rows[0]?.n) / 10000);
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

/**
 * Whether the live tests run on a fixture of this major. False without connecting when `live` is
 * unset. When `live` is set, an unreachable fixture or a major without a variant throws, so a live
 * run that cannot test fails instead of skipping.
 */
export async function liveOnMajor(
  major: number,
  url: string = FIXTURE_DATABASE_URL,
  live: boolean = LIVE,
): Promise<boolean> {
  if (!live) return false;
  const running = await runningMajor(url);
  if (!SNAPSHOT_MAJORS.includes(running)) {
    throw new Error(
      `the running fixture is PostgreSQL ${String(running)}; the known variants are ` +
        SNAPSHOT_MAJORS.join(", "),
    );
  }
  return running === major;
}
