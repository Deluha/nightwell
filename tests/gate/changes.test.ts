// How a head's configuration differs from the trusted ref's, field by field.
import { describe, expect, test } from "vitest";
import { configChanges } from "../../src/gate/changes.ts";
import type { Config } from "../../src/model/config.ts";

const at = (fields: Partial<Config>) => ({
  config: { schema_version: 1 as const, ...fields },
  path: "nightwell.config.json",
});
const changes = (trusted: Partial<Config>, head: Partial<Config>) =>
  configChanges(at(trusted), at(head)).map(({ change }) => change);

describe("configChanges", () => {
  test("the order of ignore patterns is a change, as it decides what they ignore", () => {
    expect(changes({ ignore: ["a/", "!a/b"] }, { ignore: ["!a/b", "a/"] })).toEqual([
      "ignore-changed",
    ]);
    expect(changes({ ignore: ["a/"] }, { ignore: ["a/"] })).toEqual([]);
  });

  test("a rule switched on again and a suppression taken away are changes", () => {
    const off = { rules_off: [{ rule: "db.a.one", reason: "r" }] };
    expect(changes(off, {})).toEqual(["rule-off-removed"]);
    const suppressions = { suppressions: [{ id: "00000000000000aa", reason: "r" }] };
    expect(changes(suppressions, {})).toEqual(["suppression-removed"]);
  });
});
