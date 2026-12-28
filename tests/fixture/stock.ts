// Throwaway stock PostgreSQL containers for live tests, and the process helpers that drive them.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

export const PSQL = ["psql", "-U", "postgres", "-d", "postgres", "-X"];

export interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function run(command: string, args: string[], input = ""): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

export async function ok(command: string, args: string[], input = ""): Promise<string> {
  const result = await run(command, args, input);
  // stderr can carry object names from a dump, so it is not part of the message
  if (result.code !== 0) throw new Error(`${command} ${args[0] ?? ""} exited with ${String(result.code)}`);
  return result.stdout;
}

/** The pinned stock PostgreSQL 17 image under its local tag, pulled when it is absent. */
export async function stockImage(): Promise<string> {
  return (
    await ok("bash", ["-c", ". scripts/fixture/lib.sh; pull_pinned STOCK_PG17 >&2; repo_tag STOCK_PG17"])
  ).trim();
}

/**
 * Starts a container with a throwaway password and waits for its server. It publishes no port
 * unless `publish` is set, and then only on the loopback address; the result is its connection string.
 */
export async function startStock(name: string, image: string, publish = false): Promise<string> {
  const password = randomBytes(16).toString("hex");
  await ok("docker", [
    "run",
    "-d",
    "--name",
    name,
    ...(publish ? ["-p", "127.0.0.1::5432"] : []),
    "-e",
    `POSTGRES_PASSWORD=${password}`,
    image,
  ]);
  for (let attempt = 0; ; attempt++) {
    const ready = await run("docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]);
    if (ready.code === 0) break;
    if (attempt >= 60) throw new Error("the stock database did not become ready");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!publish) return "";
  const address = (await ok("docker", ["port", name, "5432/tcp"])).split("\n")[0] ?? "";
  const url = new URL(`postgresql://postgres@${address}/postgres?sslmode=disable`);
  url.password = password;
  return url.href;
}
