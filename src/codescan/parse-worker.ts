// The worker side of parse.ts.
import { parentPort } from "node:worker_threads";
import { extractFacts } from "./extract.ts";
import type { ParseResult, Source } from "./parse.ts";
import { parseSource } from "./syntax.ts";

// Whatever stops the walk, a cap or a fault in it, costs the file and never the scan.
function extract(...[file, patterns]: Parameters<typeof extractFacts>): ParseResult {
  try {
    return { ok: true, facts: extractFacts(file, patterns) };
  } catch {
    return { ok: false, reason: "resource-limit", line: null, column: null };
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

parentPort?.on("message", (source: Source) => parentPort?.postMessage(check(source)));
parentPort?.postMessage("ready");
