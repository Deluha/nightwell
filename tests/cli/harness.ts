import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { run, type Api } from "../../src/cli/run.ts";
import * as publicApi from "../../src/index.ts";
import type { CatalogSnapshot } from "../../src/index.ts";
import { emptySnapshot } from "../engine/build.ts";

export interface Captured {
  code: number;
  out: string;
  err: string;
}

export interface Setup {
  env?: Record<string, string>;
  stdin?: string;
  signal?: AbortSignal;
  /** Sees each write to standard error as it is made. */
  onErr?: (text: string) => void;
  /** Standard output is a terminal. */
  outIsTty?: boolean;
  api?: Partial<Api>;
  /** The working directory the run sees. */
  cwd?: string;
  now?: () => Date;
}

export async function capture(argv: string[], setup: Setup = {}): Promise<Captured> {
  let out = "";
  let err = "";
  const code = await run(
    argv,
    {
      out: (t) => (out += t),
      err: (t) => {
        err += t;
        setup.onErr?.(t);
      },
      env: setup.env ?? {},
      // `audit` scans the working directory: never the repository unless a test asks for it.
      cwd: setup.cwd ?? tempDir(),
      ...(setup.now === undefined ? {} : { now: setup.now }),
      ...(setup.outIsTty === undefined ? {} : { outIsTty: setup.outIsTty }),
      stdin: () => Promise.resolve(setup.stdin ?? ""),
      ...(setup.signal === undefined ? {} : { signal: setup.signal }),
    },
    { ...publicApi, ...setup.api },
  );
  return { code, out, err };
}

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nightwell-cli-"));
  made.push(dir);
  return dir;
}

export function completeSnapshot(): CatalogSnapshot {
  const snapshot = emptySnapshot();
  snapshot.header.created_at = "2026-12-02T10:00:00.000Z";
  snapshot.coverage = [{ query: "q", status: "complete", rows: 0, detail: null }];
  return snapshot;
}

export function partialSnapshot(): CatalogSnapshot {
  const snapshot = completeSnapshot();
  snapshot.coverage.push({ query: "p", status: "no-privilege", rows: 0, detail: null });
  return snapshot;
}

/** A collector stand-in that records the options it was given. */
export function fakeCollector(snapshot: CatalogSnapshot = completeSnapshot()) {
  const calls: Parameters<Api["collectSnapshot"]>[0][] = [];
  const collectSnapshot: Api["collectSnapshot"] = (options) => {
    calls.push(options);
    return Promise.resolve(snapshot);
  };
  return { calls, api: { collectSnapshot } };
}
