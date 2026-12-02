import { describe, expect, test } from "vitest";
import { findingId, subjectDisplay, type Subject } from "../../src/model/index.ts";

const subject: Subject = {
  kind: "policy",
  schema: "public",
  name: "owner_only",
  signature: null,
  parent: "public.notes",
};

describe("findingId", () => {
  test("is stable for a fixed input", () => {
    expect(findingId("db.auth.helper-call", subject)).toBe("25f6b9d82cf3f712");
  });

  test("is 16 lowercase hex characters", () => {
    expect(findingId("db.auth.helper-call", subject)).toMatch(/^[0-9a-f]{16}$/);
  });

  test("changes with each identity field", () => {
    const base = findingId("db.auth.helper-call", subject);
    const variants: [string, Subject][] = [
      ["db.auth.other", subject],
      ["db.auth.helper-call", { ...subject, kind: "trigger" }],
      ["db.auth.helper-call", { ...subject, schema: "other" }],
      ["db.auth.helper-call", { ...subject, schema: null }],
      ["db.auth.helper-call", { ...subject, name: "other" }],
      ["db.auth.helper-call", { ...subject, signature: "integer" }],
      ["db.auth.helper-call", { ...subject, parent: "public.other" }],
    ];
    const ids = variants.map(([rule, changed]) => findingId(rule, changed));
    expect(ids.every((id) => id !== base)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("does not confuse a schema-less name with a qualified one", () => {
    const a = findingId("db.a.b", { ...subject, schema: null, name: "x.y" });
    const b = findingId("db.a.b", { ...subject, schema: "x", name: "y" });
    expect(a).toBe(b);
  });
});

describe("subjectDisplay", () => {
  const of = (kind: Subject["kind"], extra: Partial<Subject>): Subject => ({
    kind,
    schema: null,
    name: "n",
    signature: null,
    parent: null,
    ...extra,
  });

  test.each<[string, Subject, string]>([
    ["a table-scoped subject", subject, "public.notes.owner_only"],
    [
      "a function",
      of("function", { schema: "s", name: "f", signature: "a integer" }),
      "s.f(a integer)",
    ],
    [
      "a grant",
      of("grant", { schema: "s", name: "t", parent: "table:a:b:SELECT" }),
      "table s.t to a:b (SELECT)",
    ],
    [
      "an extension, by its name",
      of("extension", { schema: "extensions", name: "pg_net" }),
      "pg_net",
    ],
    [
      "a role setting, by its role and its name",
      of("role-setting", { name: "authenticator", parent: "pgrst.x" }),
      "authenticator (pgrst.x)",
    ],
    [
      "default privileges of a grantor whose name holds a colon",
      of("default-privilege", { schema: "public", name: "table", parent: "a:b:anon:SELECT" }),
      "default privileges of a:b in public on table to anon (SELECT)",
    ],
    [
      "default privileges in a schema",
      of("default-privilege", { schema: "public", name: "table", parent: "owner:anon:SELECT" }),
      "default privileges of owner in public on table to anon (SELECT)",
    ],
    [
      "default privileges in every schema",
      of("default-privilege", { name: "function", parent: "owner:anon:EXECUTE" }),
      "default privileges of owner in all schemas on function to anon (EXECUTE)",
    ],
    [
      "a publication table",
      of("publication-table", { schema: "s", name: "t", parent: "p" }),
      "s.t",
    ],
  ])("%s", (_, input, text) => {
    expect(subjectDisplay(input)).toBe(text);
  });
});
