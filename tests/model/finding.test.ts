import { describe, expect, test } from "vitest";
import { findingId, type Subject } from "../../src/model/index.ts";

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
