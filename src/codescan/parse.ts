// Parses JavaScript and TypeScript in one worker thread, so that a file that takes too long or needs
// too much memory costs that file and not the scan. The syntax tree never leaves the worker, which
// answers with the facts of facts.ts. The parser's message stays there too: it quotes the file (R9).
import { Worker, type ResourceLimits } from "node:worker_threads";
import type { ConfigFormat } from "../model/rule.ts";
import type { ConfigTable } from "./config-text.ts";
import type { FileFacts, LiteralPatterns } from "./facts.ts";
import type { Parsed } from "./input.ts";
import type { Position, ScriptLanguage } from "./script-blocks.ts";

export const PARSE_TIME_LIMIT_MS = 10_000;
// A `--max-old-space-size` given to the process, as in NODE_OPTIONS, takes the place of these.
export const PARSE_MEMORY_LIMITS: ResourceLimits = {
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 32,
};

export interface Source {
  text: string;
  language: ScriptLanguage;
  /** Where `text` starts in its file, when it is a block of one. */
  start?: Position;
  /** What its literals are looked through for; none when absent. */
  patterns?: LiteralPatterns | undefined;
}

export type ParseFailure = "syntax" | "time-limit" | "resource-limit" | "internal-error";

/** `line` is from 1 and `column` from 0, as in `Position`; both are null when unknown. */
export type ParseResult =
  | { ok: true; facts: FileFacts }
  | { ok: false; reason: ParseFailure; line: number | null; column: number | null };

/** A configuration file for the worker to read, told apart from a source by `format`. */
export interface ConfigSource {
  text: string;
  format: ConfigFormat;
}

export interface Parser {
  parse(source: Source): Promise<ParseResult>;
  parseConfig(text: string, format: ConfigFormat): Promise<Parsed<ConfigTable>>;
  close(): Promise<void>;
}

// Node runs the source by stripping its types; the build holds JavaScript.
const WORKER = new URL(
  import.meta.url.endsWith(".ts") ? "./parse-worker.ts" : "./parse-worker.js",
  import.meta.url,
);

/** The worker's next message; null when it exits first, "late" when the time runs out. */
function nextMessage(worker: Worker, timeMs?: number): Promise<unknown> {
  return new Promise((resolve) => {
    const timer =
      timeMs === undefined
        ? undefined
        : setTimeout(() => {
            settle("late");
          }, timeMs);
    const exited = (): void => {
      settle(null);
    };
    function settle(value: unknown): void {
      clearTimeout(timer);
      worker.off("message", settle).off("exit", exited);
      resolve(value);
    }
    worker.on("message", settle).on("exit", exited);
  });
}

export function createParser(limits: { timeMs?: number; memory?: ResourceLimits } = {}): Parser {
  const { timeMs = PARSE_TIME_LIMIT_MS, memory = PARSE_MEMORY_LIMITS } = limits;
  let current: Worker | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  async function start(): Promise<Worker> {
    const worker = new Worker(WORKER, {
      env: {},
      execArgv: [],
      resourceLimits: memory,
      // Piped and left unread, so that nothing reaches this process's output. Reading them would
      // keep an idle worker from letting the process end.
      stdout: true,
      stderr: true,
    });
    // An unheard error would end the process; the exit that follows it is what counts.
    worker.on("error", () => undefined);
    worker.on("exit", () => {
      if (current === worker) current = undefined;
    });
    if ((await nextMessage(worker)) === null) throw new Error("the parser worker did not start");
    return worker;
  }

  /** The worker's answer, or why there is none; the worker is then gone. */
  async function ask(
    message: Source | ConfigSource,
  ): Promise<{ reply: unknown } | { failed: "resource-limit" | "time-limit" }> {
    const worker = (current ??= await start());
    worker.ref();
    worker.postMessage(message);
    const reply = await nextMessage(worker, timeMs);
    if (reply === null || reply === "late") {
      current = undefined;
      await worker.terminate();
      return { failed: reply === null ? "resource-limit" : "time-limit" };
    }
    worker.unref();
    return { reply };
  }

  function queued<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    parse(source) {
      return queued(async (): Promise<ParseResult> => {
        const answer = await ask(source);
        if ("reply" in answer) return answer.reply as ParseResult;
        return { ok: false, reason: answer.failed, line: null, column: null };
      });
    },
    parseConfig(text, format) {
      return queued(async (): Promise<Parsed<ConfigTable>> => {
        const answer = await ask({ text, format });
        if ("reply" in answer) return answer.reply as Parsed<ConfigTable>;
        return { ok: false, reason: answer.failed };
      });
    },
    async close() {
      await queue;
      await current?.terminate();
    },
  };
}
