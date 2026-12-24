// Reading a syntax tree: how a source is parsed, and the small questions asked of its nodes.
import { parse, type ParserPlugin } from "@babel/parser";
import type * as t from "@babel/types";
import { DIRECTIVE, MAX_DIRECTIVE_RULES, type Directive } from "./facts.ts";
import { keptName } from "./scopes.ts";
import type { Position, ScriptLanguage } from "./script-blocks.ts";

// The legacy form is the one that allows decorators on parameters.
const DECORATORS: ParserPlugin[] = ["decorators-legacy", "decoratorAutoAccessors"];
// JSX is common in `.js` files. It stays off for `.ts`, where `<T>value` is a cast.
const PLUGINS: Record<ScriptLanguage, ParserPlugin[]> = {
  js: ["jsx", ...DECORATORS],
  jsx: ["jsx", ...DECORATORS],
  ts: ["typescript", ...DECORATORS],
  tsx: ["typescript", "jsx", ...DECORATORS],
};

/** Throws what the parser throws. `start` is where the text starts in its file. */
export function parseSource(text: string, language: ScriptLanguage, start?: Position): t.File {
  // A byte-order mark would hide a `#!` line from the parser.
  return parse(text.replace(/^\uFEFF/, ""), {
    sourceType: "unambiguous",
    plugins: PLUGINS[language],
    // What the parser can recover from is valid code to some tool, and is not a failure here.
    errorRecovery: true,
    allowReturnOutsideFunction: true,
    attachComment: false,
    ...(start && { startIndex: start.offset, startLine: start.line, startColumn: start.column }),
  });
}

export const TRANSPARENT = new Set([
  "ParenthesizedExpression",
  "TSNonNullExpression",
  "TSInstantiationExpression",
]);
export const ASSERTIONS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion"]);

export const isNode = (value: unknown): value is t.Node =>
  typeof value === "object" && value !== null && typeof (value as t.Node).type === "string";

/** The text of a string or of a template with no expression, else null. */
export function literalText(node: t.Node): string | null {
  if (node.type === "StringLiteral") return node.value;
  if (node.type !== "TemplateLiteral" || node.expressions.length > 0) return null;
  return node.quasis[0]?.value.cooked ?? null;
}

const IDENTIFIER = /^#?[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;

/** Whether a name is written as an identifier is: no other text of a project is shown as a name. */
export const isIdentifier = (name: string): boolean => IDENTIFIER.test(name);

/** The name of a property or member; null when it is computed. */
export function propertyName(key: t.Node, computed: boolean): string | null {
  if (key.type === "PrivateName") return keptName(`#${key.id.name}`);
  if (key.type === "Identifier" && !computed) return keptName(key.name);
  if (key.type === "NumericLiteral" && !computed) return String(key.value);
  const text = literalText(key);
  return text === null ? null : keptName(text);
}

export function unwrapped(node: t.Node): t.Node {
  let current = node;
  for (;;) {
    if (current.type === "AwaitExpression") current = current.argument;
    else if (TRANSPARENT.has(current.type) || ASSERTIONS.has(current.type)) {
      current = (current as t.TSNonNullExpression).expression;
    } else return current;
  }
}

/** The directive a line comment holds, or null. */
export function directive(comment: t.Comment): Directive | null {
  if (comment.type !== "CommentLine") return null;
  const text = comment.value.trim();
  if (!text.startsWith(DIRECTIVE)) return null;
  const rest = text.slice(DIRECTIVE.length);
  const separator = /(?:^|\s)--(?:\s|$)/.exec(rest);
  const ids = (separator ? rest.slice(0, separator.index) : rest).split(",");
  const after = ids.splice(MAX_DIRECTIVE_RULES);
  if (after.length > 0) ids.push(after.join(","));
  const reason = separator ? rest.slice(separator.index + separator[0].length).trim() : "";
  return {
    line: comment.loc?.start.line ?? 1,
    rules: ids.map((id) => id.trim()).filter((id) => id !== ""),
    reason: reason === "" ? null : reason,
  };
}
