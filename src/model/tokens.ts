// How one token of a snapshot's stream reads; the one home of these three questions.
import type { Token } from "./snapshot.ts";

export function isName(token: Token | undefined): token is Token {
  return token !== undefined && (token.t === "identifier" || token.t === "keyword");
}

export function isPunctuation(token: Token | undefined, text: string): boolean {
  return token?.t === "punctuation" && token.v === text;
}

/** An identifier keeps its case; a quoted one loses its quotes, so it matches the catalog's name. */
export function nameOf(token: Token): string {
  const { v } = token;
  if (token.t === "identifier" && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replaceAll('""', '"');
  }
  return v;
}
