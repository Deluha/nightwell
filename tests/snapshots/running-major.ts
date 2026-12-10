// The PostgreSQL major of the running fixture, for the live tests that belong to one variant.
import pg from "pg";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";
import { LIVE } from "../proofs/live.ts";
import { SNAPSHOT_MAJORS, type SnapshotMajor } from "./paths.ts";

/** The server's major version; a connection error is thrown, never turned into a skip. */
async function runningMajor(url: string = FIXTURE_DATABASE_URL): Promise<number> {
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

/** Whether the running major is the requested one; a running major without a variant throws. */
export function isRunningMajor(running: number, major: SnapshotMajor): boolean {
  if (!SNAPSHOT_MAJORS.includes(running)) {
    throw new Error(
      `the running fixture is PostgreSQL ${String(running)}; the known variants are ` +
        SNAPSHOT_MAJORS.join(", "),
    );
  }
  return running === major;
}

/**
 * Whether the live tests run on a fixture of this major. False without connecting when `live` is
 * unset. When `live` is set, an unreachable fixture or a running major without a variant throws, so
 * a live run that cannot test fails instead of skipping.
 */
export async function liveOnMajor(
  major: SnapshotMajor,
  url: string = FIXTURE_DATABASE_URL,
  live: boolean = LIVE,
): Promise<boolean> {
  if (!live) return false;
  return isRunningMajor(await runningMajor(url), major);
}
