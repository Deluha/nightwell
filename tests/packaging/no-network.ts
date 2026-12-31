// Preloaded with `--import` into a run of the CLI. The functions of dns, dgram, net, http, https and
// child_process replaced below, `fetch` and `process.execve` say so on standard error, so an attempt
// shows even where the caller swallows the error. Workers get the same replacements.
import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { writeSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import process from "node:process";
import workerThreads from "node:worker_threads";

const refuse = (name: string) => (): never => {
  writeSync(2, `network attempted: ${name}\n`);
  throw new Error(`network attempted: ${name}`);
};

for (const [label, module] of Object.entries({
  dns,
  "dns.promises": dns.promises,
  "dns.Resolver": dns.Resolver.prototype,
  "dns.promises.Resolver": dns.promises.Resolver.prototype,
})) {
  for (const name of Object.keys(module)) {
    if (/^(lookup|resolve|reverse)/.test(name)) {
      Object.assign(module, { [name]: refuse(`${label}.${name}`) });
    }
  }
}
for (const name of ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"]) {
  Object.assign(childProcess, { [name]: refuse(`child_process.${name}`) });
}
Object.assign(childProcess.ChildProcess.prototype, { spawn: refuse("ChildProcess.spawn") });
if ("execve" in process) Object.assign(process, { execve: refuse("process.execve") });
Object.assign(dgram, { createSocket: refuse("dgram.createSocket") });
Object.assign(net, { connect: refuse("net.connect"), createConnection: refuse("net.connect") });
Object.assign(net.Socket.prototype, { connect: refuse("net.Socket.connect") });
Object.assign(http, { request: refuse("http.request"), get: refuse("http.get") });
Object.assign(https, { request: refuse("https.request"), get: refuse("https.get") });
Object.assign(globalThis, { fetch: refuse("fetch") });

// A worker given its own `execArgv` does not get this preload, so it is added there.
class OfflineWorker extends workerThreads.Worker {
  constructor(file: string | URL, options: workerThreads.WorkerOptions = {}) {
    const { execArgv } = options;
    super(
      file,
      execArgv === undefined
        ? options
        : { ...options, execArgv: [...execArgv, "--import", import.meta.url] },
    );
  }
}
Object.assign(workerThreads, { Worker: OfflineWorker });
syncBuiltinESMExports();
