import { describe, expect, test } from "vitest";
import { acceptedSource, READ_NOT_BEFORE } from "../../scripts/lib/accepted-sources.ts";

describe("acceptedSource", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";

  test("accepts the accepted hosts and paths", () => {
    const accepted = [
      `https://github.com/supabase/supabase/blob/${sha}/apps/docs/a.mdx`,
      `https://github.com/supabase/auth/tree/${sha}/migrations`,
      "https://supabase.com/docs/guides/auth",
      "https://www.postgresql.org/docs/17/postgres-fdw.html",
      "https://postgresql.org/docs/current/sql-grant.html",
    ];
    expect(accepted.filter((url) => !acceptedSource(new URL(url)))).toEqual([]);
    expect(accepted.filter((url) => !acceptedSource(url))).toEqual([]);
  });

  test("refuses everything else", () => {
    const refused = [
      "https://supabase.com/blog/post",
      "https://supabase.com/",
      "https://github.com/supabase/supabase/blob/main/README.md",
      `https://github.com/supabase/supabase/blob/${sha.slice(1)}/a.md`,
      `https://github.com/supabase/supabase/raw/${sha}/a.md`,
      `https://github.com/other/repo/blob/${sha}/a.md`,
      `https://github.com/supabase-evil/x/blob/${sha}/a.md`,
      "https://www.postgresql.org/about/news",
      "https://postgresql.org/",
      "https://docs.supabase.com/docs/x",
      `http://github.com/supabase/supabase/blob/${sha}/a.md`,
      "https://supabase.com/docs/../blog",
      "https://user@supabase.com/docs/a",
      "https://supabase.com:8443/docs/a",
      "not a url",
    ];
    expect(refused.filter((url) => acceptedSource(url))).toEqual([]);
  });

  test("the earliest read date is a date", () => {
    expect(READ_NOT_BEFORE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
