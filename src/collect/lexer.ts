import { KEYWORDS } from "./keywords.ts";

// A lexer for PostgreSQL text read from a catalog, written to agree with the server's scanner on
// token boundaries and kinds. It is total: it never throws, and malformed input (an unterminated
// string, comment or quoted identifier) ends in one token that runs to the end of the input.

export const MAX_INPUT_BYTES = 1024 * 1024;
export const MAX_TOKENS = 100_000;

export const LEX_KINDS = [
  "keyword",
  "identifier",
  "quoted-identifier",
  "string",
  "number",
  "parameter",
  "operator",
  "punctuation",
  "comment",
] as const;
export type LexKind = (typeof LEX_KINDS)[number];

/** A token is a range of the input; `text` is read from it on demand. */
export interface LexToken {
  kind: LexKind;
  start: number;
  end: number;
}

export interface LexResult {
  tokens: LexToken[];
  /** The input or the token count passed a cap; `tokens` is then incomplete. */
  exceeded: boolean;
}

const SPACE = " \t\n\r\f\v";
const OPERATOR_CHARS = "~!@#^&|`?+-*/%<>=";
/** The characters that may end a multi-character operator only beside one of the others. */
const NON_SQL_OPERATOR_CHARS = "~!@#^&|`?%";
const QUOTE = "'";
/** The server refuses an operator of this many characters or more, so no stored text holds one. */
const MAX_OPERATOR_LENGTH = 63;

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";
const isIdentStart = (c: string | undefined): boolean =>
  c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c >= "\x80");
const isIdentPart = (c: string | undefined): boolean => isIdentStart(c) || isDigit(c) || c === "$";

/** Lower case for ASCII only, as the server folds an unquoted identifier. */
export function foldIdentifier(text: string): string {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

function lineCommentEnd(input: string, start: number): number {
  let i = start;
  while (i < input.length && input[i] !== "\n" && input[i] !== "\r") i++;
  return i;
}

function blockCommentEnd(input: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < input.length) {
    if (input[i] === "/" && input[i + 1] === "*") {
      depth++;
      i += 2;
    } else if (input[i] === "*" && input[i + 1] === "/") {
      depth--;
      i += 2;
      if (depth === 0) return i;
    } else {
      i++;
    }
  }
  return input.length;
}

/**
 * After a closing quote, a string goes on when a newline separates it from another quote (blanks and
 * line comments may sit around the newline). Returns the index of that quote, or -1.
 */
function continuationQuote(input: string, from: number): number {
  let i = from;
  for (;;) {
    while (input[i] === " " || input[i] === "\t" || input[i] === "\f") i++;
    if (input[i] === "-" && input[i + 1] === "-") i = lineCommentEnd(input, i);
    else break;
  }
  if (input[i] !== "\n" && input[i] !== "\r") return -1;
  i++;
  for (;;) {
    while (i < input.length && SPACE.includes(input[i] ?? "")) i++;
    if (input[i] === "-" && input[i + 1] === "-") {
      const end = lineCommentEnd(input, i);
      if (input[end] === undefined) break;
      i = end + 1;
    } else break;
  }
  return input[i] === QUOTE ? i : -1;
}

type QuoteMode = "standard" | "escape" | "bit";

/** The end of a quoted string whose opening quote is at `open`, following continuations. */
function stringEnd(input: string, open: number, mode: QuoteMode): number {
  let i = open + 1;
  for (;;) {
    while (i < input.length) {
      const c = input[i];
      if (c === QUOTE) {
        if (mode !== "bit" && input[i + 1] === QUOTE) i += 2;
        else break;
      } else if (c === "\\" && mode === "escape") {
        i += 2;
      } else {
        i++;
      }
    }
    if (i >= input.length) return input.length;
    i++;
    const next = continuationQuote(input, i);
    if (next < 0) return i;
    i = next + 1;
  }
}

function quotedIdentifierEnd(input: string, open: number): number {
  let i = open + 1;
  while (i < input.length) {
    if (input[i] === '"') {
      if (input[i + 1] === '"') i += 2;
      else return i + 1;
    } else {
      i++;
    }
  }
  return input.length;
}

function integerEnd(input: string, start: number): number {
  let i = start;
  for (;;) {
    if (isDigit(input[i])) i++;
    else if (input[i] === "_" && isDigit(input[i + 1])) i += 2;
    else return i;
  }
}

function radixEnd(input: string, start: number, digit: RegExp): number {
  let i = start + 2;
  let digits = 0;
  for (;;) {
    const skip = input[i] === "_" ? 1 : 0;
    const c = input[i + skip];
    if (c !== undefined && digit.test(c)) {
      i += skip + 1;
      digits++;
    } else {
      return digits > 0 ? i : start;
    }
  }
}

const RADIX_DIGITS: Readonly<Record<string, RegExp>> = {
  x: /[0-9a-f]/i,
  o: /[0-7]/,
  b: /[01]/,
};

function numberEnd(input: string, start: number): number {
  const radix = RADIX_DIGITS[(input[start + 1] ?? "").toLowerCase()];
  if (input[start] === "0" && radix !== undefined) {
    const end = radixEnd(input, start, radix);
    if (end > start) return end;
  }
  let i = start;
  if (input[i] === ".") {
    i = integerEnd(input, i + 1);
  } else {
    i = integerEnd(input, i);
    // `1..` is the number 1 and the two dots, as in the server.
    if (input[i] === "." && input[i + 1] !== ".") {
      i = integerEnd(input, i + 1);
    } else if (input[i] === "." && input[i + 1] === ".") {
      return i;
    }
  }
  if (input[i] === "e" || input[i] === "E") {
    const sign = input[i + 1] === "+" || input[i + 1] === "-" ? 1 : 0;
    if (isDigit(input[i + 1 + sign])) i = integerEnd(input, i + 1 + sign);
  }
  return i;
}

function operatorEnd(input: string, start: number): number {
  let end = start;
  // The cap keeps the scan, and so the whole lex, linear when many operators are cut short below.
  const limit = Math.min(input.length, start + MAX_OPERATOR_LENGTH);
  while (end < limit && OPERATOR_CHARS.includes(input[end] ?? "")) end++;
  let length = end - start;
  const text = input.slice(start, end);
  const cuts = [text.indexOf("/*"), text.indexOf("--")].filter((index) => index >= 0);
  if (cuts.length > 0) length = Math.min(...cuts);
  const last = text[length - 1];
  if (length > 1 && (last === "+" || last === "-")) {
    let qualifying = false;
    for (let i = length - 2; i >= 0; i--) {
      if (NON_SQL_OPERATOR_CHARS.includes(text[i] ?? "")) {
        qualifying = true;
        break;
      }
    }
    if (!qualifying) {
      do length--;
      while (length > 1 && (text[length - 1] === "+" || text[length - 1] === "-"));
    }
  }
  return start + length;
}

/** `$tag$ ... $tag$`, a parameter, or a lone dollar sign. */
function dollarEnd(input: string, start: number): { end: number; kind: LexKind } {
  if (isDigit(input[start + 1])) {
    let i = start + 1;
    while (isDigit(input[i])) i++;
    return { end: i, kind: "parameter" };
  }
  let i = start + 1;
  if (isIdentStart(input[i])) {
    while (isIdentPart(input[i]) && input[i] !== "$") i++;
  }
  if (input[i] !== "$") return { end: start + 1, kind: "punctuation" };
  const delimiter = input.slice(start, i + 1);
  const close = input.indexOf(delimiter, i + 1);
  return { end: close < 0 ? input.length : close + delimiter.length, kind: "string" };
}

function byteLength(input: string): number {
  return Buffer.byteLength(input, "utf8");
}

export function lex(input: string, maxTokens: number = MAX_TOKENS): LexResult {
  const tokens: LexToken[] = [];
  // Three UTF-8 bytes bound a UTF-16 unit, so only a long input needs the exact count.
  if (input.length * 3 > MAX_INPUT_BYTES && byteLength(input) > MAX_INPUT_BYTES) {
    return { tokens, exceeded: true };
  }
  let i = 0;
  while (i < input.length) {
    const c = input[i] ?? "";
    if (SPACE.includes(c)) {
      i++;
      continue;
    }
    if (tokens.length >= maxTokens) return { tokens, exceeded: true };
    const next = input[i + 1];
    let kind: LexKind;
    let end: number;
    if (c === "-" && next === "-") {
      kind = "comment";
      end = lineCommentEnd(input, i);
    } else if (c === "/" && next === "*") {
      kind = "comment";
      end = blockCommentEnd(input, i);
    } else if (c === QUOTE) {
      kind = "string";
      end = stringEnd(input, i, "standard");
    } else if (c === '"') {
      kind = "quoted-identifier";
      end = quotedIdentifierEnd(input, i);
    } else if (isIdentStart(c)) {
      const lower = c.toLowerCase();
      if (next === QUOTE && (lower === "e" || lower === "b" || lower === "x")) {
        kind = "string";
        end = stringEnd(input, i + 1, lower === "e" ? "escape" : "bit");
      } else if (next === QUOTE && lower === "n") {
        kind = "keyword";
        end = i + 1;
      } else if (lower === "u" && next === "&" && input[i + 2] === QUOTE) {
        kind = "string";
        end = stringEnd(input, i + 2, "standard");
      } else if (lower === "u" && next === "&" && input[i + 2] === '"') {
        kind = "quoted-identifier";
        end = quotedIdentifierEnd(input, i + 2);
      } else {
        end = i + 1;
        while (isIdentPart(input[end])) end++;
        kind = KEYWORDS.has(foldIdentifier(input.slice(i, end))) ? "keyword" : "identifier";
      }
    } else if (isDigit(c) || (c === "." && isDigit(next))) {
      kind = "number";
      end = numberEnd(input, i);
    } else if (c === "$") {
      ({ end, kind } = dollarEnd(input, i));
    } else if ((c === ":" && (next === ":" || next === "=")) || (c === "." && next === ".")) {
      kind = "punctuation";
      end = i + 2;
    } else if (OPERATOR_CHARS.includes(c)) {
      kind = "operator";
      end = operatorEnd(input, i);
    } else {
      kind = "punctuation";
      end = i + 1;
    }
    tokens.push({ kind, start: i, end });
    i = end;
  }
  return { tokens, exceeded: false };
}

/**
 * The value of a string token: the text between its quotes with doubled quotes and (in an escape
 * string) backslash escapes resolved, continuations joined. Null for the forms whose value is not
 * read: bit strings and Unicode-escape strings.
 */
export function stringValue(text: string): string | null {
  const first = text[0] ?? "";
  if (first === "$") {
    const tagEnd = text.indexOf("$", 1);
    const tag = text.slice(0, tagEnd + 1);
    const bodyEnd =
      text.endsWith(tag) && text.length >= 2 * tag.length ? text.length - tag.length : text.length;
    return text.slice(tag.length, bodyEnd);
  }
  const lower = first.toLowerCase();
  if (lower === "b" || lower === "x" || lower === "u") return null;
  const mode: QuoteMode = lower === "e" ? "escape" : "standard";
  let i = text.indexOf(QUOTE);
  let value = "";
  for (;;) {
    i++;
    while (i < text.length) {
      const c = text[i];
      if (c === QUOTE) {
        if (text[i + 1] === QUOTE) {
          value += QUOTE;
          i += 2;
          continue;
        }
        break;
      }
      if (c === "\\" && mode === "escape") {
        const [piece, used] = escapeValue(text, i + 1);
        value += piece;
        i += 1 + used;
        continue;
      }
      value += c ?? "";
      i++;
    }
    const next = continuationQuote(text, i + 1);
    if (next < 0) return value;
    i = next;
  }
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** One backslash escape of an escape string, starting after the backslash: [value, characters used]. */
function escapeValue(text: string, at: number): [string, number] {
  const c = text[at];
  if (c === undefined) return ["", 0];
  const simple = SIMPLE_ESCAPES[c];
  if (simple !== undefined) return [simple, 1];
  const pattern = /^(?:[0-7]{1,3}|x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})/.exec(
    text.slice(at, at + 9),
  );
  if (pattern !== null) {
    const digits = pattern[0];
    const code =
      digits.startsWith("x") || digits.startsWith("u") || digits.startsWith("U")
        ? parseInt(digits.slice(1), 16)
        : parseInt(digits, 8);
    return [code <= 0x10ffff ? String.fromCodePoint(code) : "", digits.length];
  }
  return [c, 1];
}

/** The server's limit on an identifier, in bytes: a longer name is no routine's. */
const MAX_IDENTIFIER_BYTES = 63;
/** How many times a dollar-quoted body may sit inside another. */
const MAX_BODY_DEPTH = 2;

/**
 * The routine names a command calls, `schema.name` each, in the order found and without repeats: a
 * two-part identifier followed by `(`, also inside a dollar-quoted body. Nothing else is read out of
 * the text: no literal, no other token. A command past a cap yields none.
 */
export function routineCalls(command: string, depth = 0): string[] {
  const { tokens, exceeded } = lex(command);
  if (exceeded) return [];
  const raw = (token: LexToken | undefined): string =>
    token === undefined ? "" : command.slice(token.start, token.end);
  const name = (token: LexToken | undefined): string | null => {
    if (token === undefined) return null;
    if (token.kind === "identifier" || token.kind === "keyword") return foldIdentifier(raw(token));
    if (token.kind !== "quoted-identifier") return null;
    const text = raw(token);
    return text
      .slice(1, text.endsWith('"') && text.length > 1 ? -1 : undefined)
      .replaceAll('""', '"');
  };
  const found = new Set<string>();
  tokens.forEach((token, at) => {
    if (token.kind === "string" && raw(token).startsWith("$") && depth < MAX_BODY_DEPTH) {
      for (const call of routineCalls(stringValue(raw(token)) ?? "", depth + 1)) found.add(call);
    }
    const [schema, name2] = [name(token), name(tokens[at + 2])];
    if (schema === null || name2 === null) return;
    if (raw(tokens[at + 1]) !== "." || raw(tokens[at + 3]) !== "(") return;
    if (tokens[at - 1] !== undefined && raw(tokens[at - 1]) === ".") return;
    if ([schema, name2].some((part) => Buffer.byteLength(part, "utf8") > MAX_IDENTIFIER_BYTES))
      return;
    found.add(`${schema}.${name2}`);
  });
  return [...found];
}
