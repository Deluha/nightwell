import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { loadRulePack } from "../../src/engine/pack.ts";
import { InputFormatError } from "../../src/model/errors.ts";
import { loadShims, parseShimIndex } from "../../src/shims/load.ts";

interface Entry {
  id?: string;
  requires?: string;
  variant_of?: string;
  answers?: string;
  object?: string;
  objects?: string;
}

const entry = (one: Entry): string =>
  [
    `  - id: ${one.id ?? "a"}`,
    "    version: 1",
    "    title: t",
    "    stage: before-schema",
    `    requires: [${one.requires ?? ""}]`,
    `    variant_of: ${one.variant_of ?? "null"}`,
    `    answers: [${one.answers ?? ""}]`,
    `    objects: [${one.objects ?? `{ kind: role, name: ${one.object ?? `${one.id ?? "a"}_role`} }`}]`,
  ].join("\n");

const index = (...entries: Entry[]): string =>
  `schema_version: 1\nshims:\n${entries.map(entry).join("\n")}\n`;

describe("the shim index", () => {
  test("the shipped shims load in apply order with their SQL", () => {
    const { shims, sql, guard } = loadShims();
    const ids = [
      "roles",
      "roles-no-bypass",
      "auth-helpers",
      "extensions-schema",
      "auth-users",
      "self-check",
      "no-bypass-policies",
    ];
    expect(shims.map((shim) => shim.id)).toEqual(ids);
    expect([...sql.keys()]).toEqual(ids);
    expect([...loadShims().perTable.keys()]).toEqual(["no-bypass-policies"]);
    expect(guard.apply).toContain("@objects@");
    expect(guard.remove).toContain("@objects@");
  });

  test("every answered rule id is a rule of the built-in pack", () => {
    const rules = new Set(loadRulePack().rules.map((rule) => rule.id));
    const answered = loadShims().shims.flatMap((shim) => [
      ...shim.answers,
      ...(shim.asked_by ?? []),
    ]);
    expect(answered.length).toBeGreaterThan(0);
    expect(answered.filter((id) => !rules.has(id))).toEqual([]);
  });

  test("every header states the boundary and how the script was tested", () => {
    for (const text of loadShims().sql.values()) {
      for (const section of [
        "Stands in for:",
        "Grants:",
        "Contract",
        "Does not do:",
        "Tested:",
        "Run as a superuser.",
        "Tested as a superuser on PostgreSQL 17 only.",
        "Source and licence:",
        "It authenticates nobody, stores no file and delivers no message.",
      ]) {
        expect(text).toContain(section);
      }
    }
  });

  test("variants may create the same object", () => {
    const text = index({ object: "r" }, { id: "b", variant_of: "a", object: "r" });
    expect(parseShimIndex(text).shims).toHaveLength(2);
  });

  test("a requirement is met by a variant of the required shim", () => {
    const text = index(
      { id: "b", variant_of: "a", object: "r" },
      { id: "c", requires: "a" },
      { object: "r" },
    );
    expect(parseShimIndex(text).shims).toHaveLength(3);
  });

  test("a shim may list no object", () => {
    expect(parseShimIndex(index({ objects: "" })).shims[0]?.objects).toEqual([]);
  });

  const object = (kind: string, name: string): string => `{ kind: ${kind}, name: "${name}" }`;

  test("each kind takes a name of its own shape", () => {
    const objects = [
      object("role", "r"),
      object("schema", "s"),
      object("table", "s.t"),
      object("function", "s.f()"),
      object("function", "s.g(boolean,pg_catalog.text)"),
    ].join(", ");
    expect(parseShimIndex(index({ objects })).shims[0]?.objects).toHaveLength(5);
  });

  test.each<[string, string]>([
    ["a duplicate id", index({}, { object: "other" })],
    ["an unknown requirement", index({ requires: "z" })],
    ["a requirement listed later", index({ requires: "b" }, { id: "b" })],
    ["one object in two shims", index({ object: "r" }, { id: "b", object: "r" })],
    [
      "one rule answered by two shims",
      index({ answers: "db.a.b" }, { id: "b", answers: "db.a.b" }),
    ],
    ["a malformed rule id", index({ answers: "helper-call" })],
    ["a name that needs quoting", index({ object: '"A b"' })],
    ["a name that ends a statement", index({ object: '"a; drop role b"' })],
    ["a variant of an unknown shim", index({ variant_of: "z" })],
    ["a variant of itself", index({ variant_of: "a" })],
    [
      "one object twice in a shim",
      index({ objects: `${object("role", "r")}, ${object("role", "r")}` }),
    ],
    ["a role with a schema", index({ objects: object("role", "s.r") })],
    ["a schema with arguments", index({ objects: object("schema", "s()") })],
    ["a table without a schema", index({ objects: object("table", "t") })],
    ["a table with arguments", index({ objects: object("table", "s.t()") })],
    ["a function without a schema", index({ objects: object("function", "f()") })],
    ["a function without arguments", index({ objects: object("function", "s.f") })],
    ["an unknown key", `${index({})}extra: 1\n`],
    ["no shims", "schema_version: 1\nshims: []\n"],
    ["text that is not YAML", "["],
  ])("%s is refused", (_, text) => {
    expect(() => parseShimIndex(text)).toThrow(InputFormatError);
  });

  test("an emptied objects list names the shim and the missing file", () => {
    const directory = mkdtempSync(join(tmpdir(), "nightwell-shims-"));
    try {
      cpSync("data/shims", directory, { recursive: true });
      writeFileSync(join(directory, "index.yaml"), index({ id: "emptied", objects: "" }));
      writeFileSync(join(directory, "emptied.sql"), "-- h\n");
      expect(() => loadShims(directory)).toThrow(/emptied lists no object.*emptied\.table\.sql/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each(["roles.sql", "no-bypass-policies.table.sql", "guard.remove.sql", "index.yaml"])(
    "a missing %s is refused",
    (file) => {
      const directory = mkdtempSync(join(tmpdir(), "nightwell-shims-"));
      try {
        cpSync("data/shims", directory, { recursive: true });
        expect(loadShims(directory).shims).toHaveLength(7);
        rmSync(join(directory, file));
        expect(() => loadShims(directory)).toThrow(InputFormatError);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
