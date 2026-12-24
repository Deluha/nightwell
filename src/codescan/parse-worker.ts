// The worker side of parse.ts.
import { parentPort } from "node:worker_threads";
import { readConfigText } from "./config-text.ts";
import { extractFacts } from "./extract.ts";
import type { ConfigSource, ParseResult, Source } from "./parse.ts";
import { parseSource } from "./syntax.ts";
import { LimitReached } from "./table.ts";

// Whatever stops the walk, a cap or a fault in it, costs the file and never the scan.
export function extract(...[file, patterns]: Parameters<typeof extractFacts>): ParseResult {
  try {
    return { ok: true, facts: extractFacts(file, patterns) };
  } catch (error) {
    // Only which of the two it was is told: a fault's message may quote the source (R9).
    const capped = error instanceof LimitReached || error instanceof RangeError;
    const reason = capped ? "resource-limit" : "internal-error";
    return { ok: false, reason, line: null, column: null };
  }
}

function check({ text, language, start, patterns }: Source): ParseResult {
  try {
    const file = parseSource(text, language, start);
    return extract(file, patterns);
  } catch (error) {
    // A stack overflow from deep nesting is a RangeError.
    if (error instanceof RangeError) {
      return { ok: false, reason: "resource-limit", line: null, column: null };
    }
    const { loc } = error as { loc?: { line: number; column: number } };
    return { ok: false, reason: "syntax", line: loc?.line ?? null, column: loc?.column ?? null };
  }
}

function answer(message: Source | ConfigSource): unknown {
  if (!("format" in message)) return check(message);
  try {
    return readConfigText(message.text, message.format);
  } catch {
    return { ok: false, reason: "internal-error" };
  }
}

parentPort?.on("message", (message: Source | ConfigSource) =>
  parentPort?.postMessage(answer(message)),
);
parentPort?.postMessage("ready");
