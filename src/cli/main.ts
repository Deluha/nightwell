import process from "node:process";
import { run } from "./run.ts";
import { readStdin } from "./stdin.ts";

// A signal ends the scan through the abort signal, so the connection closes before the process does.
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    controller.abort();
  });
}

process.exitCode = await run(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  outIsTty: process.stdout.isTTY,
  cwd: process.cwd(),
  env: process.env,
  stdin: readStdin,
  signal: controller.signal,
});
