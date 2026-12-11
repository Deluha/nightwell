// Helpers of the live proofs. They act on the throwaway local fixture only: as its superuser through
// `docker exec` into the fixture's container (as tests/fixture/manifest.live.test.ts does for psql), and
// as a login role that a proof creates for itself and always drops. The hosted database is never
// touched. A failed command reports its exit code and the first line of psql's message only.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { FIXTURE_DATABASE_URL } from "../collect/fixture-url.ts";

export const LIVE = process.env["NIGHTWELL_LIVE"] === "1";
export const CONTAINER = "supabase_db_cellarbook";
const ADMIN = "supabase_admin";

interface Ran {
  out: string;
  err: string;
}

function docker(args: readonly string[], input?: string): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", [...args]);
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error(`docker exited with ${String(code)}: ${err.split("\n")[0] ?? ""}`));
    });
    child.stdin.end(input ?? "");
  });
}

/** Runs SQL as the fixture's superuser and returns its unaligned, tuples-only output. */
export async function adminSql(sql: string, database = "postgres"): Promise<string> {
  const args = ["exec", "-i", CONTAINER, "psql", "-U", ADMIN, "-d", database, "-At"];
  const { out } = await docker([...args, "-v", "ON_ERROR_STOP=1", "-f", "-"], `${sql}\n`);
  return out.trim();
}

/** A schema-only dump of the whole database, without the random key that newer pg_dump writes. */
export async function schemaDump(): Promise<string> {
  const args = ["exec", CONTAINER, "pg_dump", "-U", ADMIN, "-d", "postgres", "--schema-only"];
  const { out } = await docker(args);
  return out
    .split("\n")
    .filter((line) => !/^\\(un)?restrict /.test(line))
    .join("\n");
}

/** A short digest of the dump: the catalog fingerprint. */
export async function catalogFingerprint(): Promise<string> {
  return createHash("sha256")
    .update(await schemaDump(), "utf8")
    .digest("hex");
}

export interface TestRole {
  name: string;
  password: string;
}

/** The fixture's connection string with another user and password; the URL is never written as text. */
export function urlFor(user: string, password: string): string {
  const url = new URL(FIXTURE_DATABASE_URL);
  url.username = user;
  url.password = password;
  return url.toString();
}

export const hostAndPort = (): string => new URL(FIXTURE_DATABASE_URL).host;

/** Drops the roles an earlier, killed run of a proof left behind. */
export async function dropStaleRoles(prefix: string): Promise<void> {
  await adminSql(`do $$ declare r text; begin
    for r in select rolname from pg_roles where rolname like '${prefix}%' loop
      execute format('drop role %I', r);
    end loop; end $$;`);
}

/**
 * A login role that may scan like the fixture's `postgres` role (it is a member of it) and carries
 * the given settings. Names and the password are random and synthetic.
 */
export async function createScanRole(
  prefix: string,
  settings: Readonly<Record<string, string>> = {},
): Promise<TestRole> {
  const role = {
    name: `${prefix}${randomBytes(4).toString("hex")}`,
    password: randomBytes(12).toString("hex"),
  };
  const sets = Object.entries(settings).map(
    ([key, value]) => `alter role ${role.name} set ${key} = '${value}';`,
  );
  // bypassrls as the owner role has it: the pre-check counts ownership only by the role itself, so a role
  // that merely inherits the owner would otherwise meet row security on cron.job and be gapped.
  await adminSql(`create role ${role.name} login bypassrls password '${role.password}';
    grant postgres to ${role.name} with inherit true;
    ${sets.join("\n")}`);
  return role;
}

export async function dropRole(role: TestRole): Promise<void> {
  await adminSql(`drop role if exists ${role.name};`);
}

export interface LogRecord {
  user: string | null;
  level: string;
  message: string;
}

const RECORD =
  /^\S* \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ \S+ \[\d+\] (?:(\S+)@\S+ )?([A-Z0-9]+): {2}(.*)$/;

/** The server log since a moment, as records; a continuation line starts with a tab. */
export async function serverLog(since: Date): Promise<LogRecord[]> {
  const { out, err } = await docker(["logs", "--since", since.toISOString(), CONTAINER]);
  const records: LogRecord[] = [];
  for (const line of `${out}\n${err}`.split("\n")) {
    const head = RECORD.exec(line);
    const last = records.at(-1);
    if (head !== null) {
      records.push({ user: head[1] ?? null, level: head[2] ?? "", message: head[3] ?? "" });
    } else if (line.startsWith("\t") && last !== undefined) {
      last.message += `\n${line.slice(1)}`;
    }
  }
  return records;
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
