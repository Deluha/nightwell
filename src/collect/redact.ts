import {
  LENGTH_BUCKETS,
  type Expression,
  type LengthBucket,
  type RedactionCounts,
  type Token,
} from "../model/snapshot.ts";
import { foldIdentifier, lex, stringValue, type LexToken } from "./lexer.ts";

// Default-deny redaction (R9): a definition is stored as identifier and keyword tokens; every
// literal, long number and comment is replaced by a placeholder with a bucketed length, unless the
// rule pack asked for a kept form.

const MAX_KEPT_NUMBER_LENGTH = 6;
/** How many times a dynamic-SQL string may itself hold dynamic SQL. */
const MAX_DYNAMIC_DEPTH = 2;
const MAX_SEARCH_PATH_NAMES = 64;
const MAX_NAME_LENGTH = 256;
/**
 * A kept setting value holds identifier characters, commas and spaces only; a secret made of only these
 * would still pass.
 */
const KEPT_SETTING_VALUE = /^[A-Za-z0-9_$, ]{1,1024}$/;
/** The languages whose bodies are SQL text the lexer can read; any other body is code it cannot lex. */
const LEXED_LANGUAGES = new Set(["sql", "plpgsql"]);

export interface KeptStrings {
  exact: readonly string[];
  prefix: readonly string[];
}

/** Upper bounds (exclusive) of every bucket but the last, in the order of `LENGTH_BUCKETS`. */
const BUCKET_LIMITS = [1, 8, 32, 128] as const;

export function lengthBucket(length: number): LengthBucket {
  const index = BUCKET_LIMITS.findIndex((limit) => length < limit);
  return LENGTH_BUCKETS[index < 0 ? BUCKET_LIMITS.length : index] as LengthBucket;
}

function token(t: Token["t"], v: string, dynamic: boolean): Token {
  return dynamic ? { t, v, dynamic: true } : { t, v };
}

function unquoteIdentifier(text: string): string {
  const inner = text.endsWith('"') && text.length > 1 ? text.slice(1, -1) : text.slice(1);
  return inner.replaceAll('""', '"');
}

export class Redactor {
  readonly counts: RedactionCounts = { strings: 0, numbers: 0, comments: 0 };
  /** How many definitions were refused for passing a size cap. */
  exceeded = 0;
  private readonly exact: ReadonlySet<string>;
  private readonly prefixes: readonly string[];
  private readonly keptSettingValues: ReadonlySet<string>;

  /** `keptSettingValues` names the settings whose value is kept when it matches `KEPT_SETTING_VALUE`. */
  constructor(kept: KeptStrings, keptSettingValues: readonly string[] = []) {
    this.exact = new Set(kept.exact);
    this.keptSettingValues = new Set(keptSettingValues);
    // Longest first, so the longest matching prefix is the one kept; an empty prefix would match everything.
    this.prefixes = kept.prefix
      .filter((prefix) => prefix !== "")
      .sort((a, b) => b.length - a.length);
  }

  /** The kept form of a string value, if the pack asked for it: the value, or the prefix it starts with. */
  private keptForm(value: string): string | null {
    if (this.exact.has(value)) return value;
    return this.prefixes.find((prefix) => value.startsWith(prefix)) ?? null;
  }

  /** Null when the text passes a size cap; the caller records the gap. */
  tokens(text: string): Token[] | null {
    const tokens = this.redact(text, 0, false);
    if (tokens === null) this.exceeded++;
    return tokens;
  }

  expression(text: string | null | undefined): Expression | null {
    if (text === null || text === undefined) return null;
    const tokens = this.tokens(text);
    return tokens === null ? null : { tokens };
  }

  /** A routine body: only SQL and PL/pgSQL text is read; any other language's body is not stored. */
  routineBody(language: string, body: string | null, sqlBody: string | null): Expression | null {
    const text = sqlBody ?? body;
    if (text === null) return null;
    if (!LEXED_LANGUAGES.has(language.toLowerCase())) {
      this.counts.strings++;
      return null;
    }
    return this.expression(text);
  }

  /** A role setting `name=value` as the name and a one-token value. */
  setting(entry: string): { name: string; value: Expression } {
    const at = entry.indexOf("=");
    const name = (at < 0 ? entry : entry.slice(0, at)).slice(0, MAX_NAME_LENGTH);
    const value = at < 0 ? "" : entry.slice(at + 1);
    const kept =
      this.keptSettingValues.has(name) && KEPT_SETTING_VALUE.test(value)
        ? value
        : this.keptForm(value);
    if (kept !== null) return { name, value: { tokens: [token("kept-string", kept, false)] } };
    this.counts.strings++;
    return {
      name,
      value: { tokens: [token("redacted-string", lengthBucket(value.length), false)] },
    };
  }

  /** The schema names of a routine's `search_path` setting; every other routine setting is dropped. */
  searchPath(settings: readonly string[] | null): string[] | null {
    const entry = settings?.find((setting) => /^search_path=/i.test(setting));
    if (entry === undefined) return null;
    const input = entry.slice(entry.indexOf("=") + 1);
    const names: string[] = [];
    for (const t of lex(input).tokens) {
      const text = input.slice(t.start, t.end);
      let name: string | null = null;
      if (t.kind === "identifier" || t.kind === "keyword") name = foldIdentifier(text);
      else if (t.kind === "quoted-identifier") name = unquoteIdentifier(text);
      else if (t.kind === "string") name = stringValue(text);
      if (name !== null && name !== "" && names.length < MAX_SEARCH_PATH_NAMES) {
        names.push(name.slice(0, MAX_NAME_LENGTH));
      }
    }
    return names;
  }

  private redact(input: string, depth: number, dynamic: boolean): Token[] | null {
    const result = lex(input);
    if (result.exceeded) return null;
    const significant: LexToken[] = [];
    for (const t of result.tokens) {
      if (t.kind === "comment") this.counts.comments++;
      else significant.push(t);
    }
    const textOf = (index: number): string => {
      const t = significant[index];
      return t === undefined ? "" : input.slice(t.start, t.end);
    };
    const wordAt = (index: number): string => {
      const kind = significant[index]?.kind;
      return kind === "keyword" || kind === "identifier" ? foldIdentifier(textOf(index)) : "";
    };
    // Dynamic SQL is the string right after `execute`, or the first argument of a `format` or
    // `pg_catalog.format` call that directly follows `execute`. Any other `format` is a literal.
    const startsDynamicSql = (index: number): boolean => {
      if (wordAt(index - 1) === "execute") return true;
      if (textOf(index - 1) !== "(" || wordAt(index - 2) !== "format") return false;
      if (textOf(index - 3) !== ".") return wordAt(index - 3) === "execute";
      return wordAt(index - 4) === "pg_catalog" && wordAt(index - 5) === "execute";
    };

    const out: Token[] = [];
    significant.forEach((t, index) => {
      const text = textOf(index);
      switch (t.kind) {
        case "keyword":
        case "identifier":
          out.push(token(t.kind, foldIdentifier(text), dynamic));
          break;
        case "quoted-identifier":
          out.push(token("identifier", text, dynamic));
          break;
        case "operator":
        case "punctuation":
          out.push(token(t.kind, text, dynamic));
          break;
        case "number":
        case "parameter":
          if (text.length <= MAX_KEPT_NUMBER_LENGTH) {
            out.push(token(t.kind, text, dynamic));
          } else {
            this.counts.numbers++;
            out.push(token("redacted-number", lengthBucket(text.length), dynamic));
          }
          break;
        case "string":
          out.push(
            ...this.string(
              text,
              startsDynamicSql(index) && depth < MAX_DYNAMIC_DEPTH,
              depth,
              dynamic,
            ),
          );
          break;
        case "comment":
          break;
      }
    });
    return out;
  }

  private string(text: string, isDynamicSql: boolean, depth: number, dynamic: boolean): Token[] {
    const value = stringValue(text);
    if (value !== null) {
      const kept = this.keptForm(value);
      if (kept !== null) return [token("kept-string", kept, dynamic)];
      if (isDynamicSql) {
        const inner = this.redact(value, depth + 1, true);
        if (inner !== null) return inner;
      }
    }
    this.counts.strings++;
    return [token("redacted-string", lengthBucket((value ?? text).length), dynamic)];
  }
}
