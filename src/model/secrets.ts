// What text that carries a credential looks like, for every place that decides what may be shown (R9).

// The one home of the PostgreSQL URL scheme, `postgres:` or `postgresql:`.
const SCHEME = "postgres(?:ql)?:";
export const CONNECTION_STRING_START = new RegExp(`^${SCHEME}//`, "i");
const SCHEME_PREFIX = new RegExp(`^${SCHEME}`, "i");
// A scheme word that prose uses on its own, as in "Postgres: ok" or "Postgres:15.4,": a version of at most
// three parts, so a four-part host such as "postgresql:10.0.0.5" is not one.
const SCHEME_IN_PROSE = new RegExp(`^${SCHEME}(?:\\d+(?:\\.\\d+){0,2}[.,;:)]?)?$`, "i");
// The keyword/value form of a connection string: `host=h user=u password=p`, `sslpassword=p` too.
const KEYWORD_PASSWORD = /password\s*=/i;
// In free prose: a PostgreSQL URL, a PostgreSQL scheme with a user name ("(postgresql:u@h/d)"), or any
// URL with a user name before the host. No word boundary in front: one glued to a word still counts.
const POSTGRES_IN_TEXT = new RegExp(`${SCHEME}(?://|\\S*@)`, "i");
const CREDENTIAL_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@/i;

/**
 * True for text that starts like a PostgreSQL URL, carries a password in the keyword/value form, or is
 * any URL with a user name or password.
 */
export function isConnectionString(text: string): boolean {
  const trimmed = text.trim();
  if (SCHEME_PREFIX.test(trimmed)) return true;
  if (KEYWORD_PASSWORD.test(trimmed)) return true;
  try {
    const url = new URL(trimmed);
    return url.username !== "" || url.password !== "";
  } catch {
    return false;
  }
}

/**
 * True when free text, such as a label or a reason, has a whitespace-separated word that is a connection
 * string (`isConnectionString`), other than a scheme word prose uses such as "Postgres:15", or holds one
 * anywhere in it: a PostgreSQL URL, a PostgreSQL scheme with a user name, a `password=` pair, or a URL
 * with a user name.
 */
export function containsConnectionString(text: string): boolean {
  return (
    // A word that is a connection string, such as "https:/u@h" or "postgresql:host/db".
    text
      .trim()
      .split(/\s+/)
      .some((token) => !SCHEME_IN_PROSE.test(token) && isConnectionString(token)) ||
    POSTGRES_IN_TEXT.test(text) ||
    KEYWORD_PASSWORD.test(text) ||
    CREDENTIAL_URL.test(text)
  );
}
