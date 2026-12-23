// The worker side of parse.ts.
import { parentPort } from "node:worker_threads";
import { parse, type ParserPlugin } from "@babel/parser";
import type { ParseResult, Source } from "./parse.ts";
import type { ScriptLanguage } from "./script-blocks.ts";

// The legacy form is the one that allows decorators on parameters.
const DECORATORS: ParserPlugin[] = ["decorators-legacy", "decoratorAutoAccessors"];
// JSX is common in `.js` files. It stays off for `.ts`, where `<T>value` is a cast.
const PLUGINS: Record<ScriptLanguage, ParserPlugin[]> = {
  js: ["jsx", ...DECORATORS],
  jsx: ["jsx", ...DECORATORS],
  ts: ["typescript", ...DECORATORS],
  tsx: ["typescript", "jsx", ...DECORATORS],
};

function check({ text, language, start }: Source): ParseResult {
  try {
    // A byte-order mark would hide a `#!` line from the parser.
    parse(text.replace(/^\uFEFF/, ""), {
      sourceType: "unambiguous",
      plugins: PLUGINS[language],
      // What the parser can recover from is valid code to some tool, and is not a failure here.
      errorRecovery: true,
      allowReturnOutsideFunction: true,
      ...(start && { startIndex: start.offset, startLine: start.line, startColumn: start.column }),
    });
    return { ok: true };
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
