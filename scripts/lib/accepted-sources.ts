// The accepted public sources of R3, in one place for the rule checker and the fixture manifest test.
// Adding a host or a path is ask-first.

/** The earliest date a source may have been read: the day the evidence base was started. */
export const READ_NOT_BEFORE = "2026-11-25";

const COMMIT = /^[0-9a-f]{40}$/;

/**
 * True for an https URL with no credentials or port on: supabase.com, postgresql.org or
 * www.postgresql.org, only under /docs; or github.com, only under /supabase/ at a pinned commit
 * (/blob/<40 hex>/ or /tree/<40 hex>/).
 */
export function acceptedSource(source: URL | string): boolean {
  let url: URL;
  try {
    url = typeof source === "string" ? new URL(source) : source;
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") {
    return false;
  }
  const parts = url.pathname.split("/");
  switch (url.hostname) {
    case "supabase.com":
    case "postgresql.org":
    case "www.postgresql.org":
      return parts[1] === "docs";
    case "github.com":
      return (
        parts[1] === "supabase" &&
        ["blob", "tree"].includes(parts[3] ?? "") &&
        COMMIT.test(parts[4] ?? "")
      );
    default:
      return false;
  }
}
