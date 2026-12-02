import { describe, expect, test } from "vitest";
import { SUBJECT_KINDS } from "../../src/model/index.ts";
import { OBJECT_FIELDS } from "../fixture/manifest.ts";

describe("subject kinds", () => {
  test("every fixture object kind is a subject kind", () => {
    for (const kind of Object.keys(OBJECT_FIELDS)) {
      expect(SUBJECT_KINDS as readonly string[]).toContain(kind);
    }
  });

  test("has no duplicate", () => {
    expect(new Set(SUBJECT_KINDS).size).toBe(SUBJECT_KINDS.length);
  });
});
