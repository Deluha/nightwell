import { loadModule, parseSync } from "libpg-query";
import { beforeAll, describe, expect, test } from "vitest";
import { InputFormatError } from "../../src/model/errors.ts";
import { emitShim } from "../../src/shims/emit.ts";
import { loadShims, type ShimSet } from "../../src/shims/load.ts";
import { expectGolden } from "../report/golden.ts";

type Node = Record<string, unknown>;

const set = loadShims();

// Every top-level statement kind of each script, and no other.
const KINDS: Record<string, { apply: string[]; remove: string[] }> = {
  roles: {
    apply: [
      "CommentStmt",
      "CreateSchemaStmt",
      "DoStmt",
      "GrantRoleStmt",
      "GrantStmt",
      "TransactionStmt",
    ],
    remove: ["DoStmt", "DropRoleStmt", "DropStmt", "TransactionStmt", "VariableSetStmt"],
  },
  "auth-helpers": {
    apply: [
      "AlterOwnerStmt",
      "CommentStmt",
      "CreateFunctionStmt",
      "CreateSchemaStmt",
      "DoStmt",
      "GrantStmt",
      "TransactionStmt",
    ],
    remove: ["DoStmt", "DropStmt", "TransactionStmt", "VariableSetStmt"],
  },
};

const statements = (sql: string): Node[] =>
  (parseSync(sql) as { stmts: { stmt: Node }[] }).stmts.map(({ stmt }) => stmt);

beforeAll(async () => {
  await loadModule();
});

describe.each(set.shims.map((shim) => shim.id))("the scripts of %s", (id) => {
  const scripts = emitShim(set, id);

  test.each(["apply", "remove"] as const)("the %s script", (which) => {
    const sql = scripts[which];
    expectGolden(`tests/golden/shims/${id}.${which}.sql`, sql);
    const kinds = statements(sql).map((statement) => Object.keys(statement)[0] ?? "");
    expect([...new Set(kinds)].sort()).toEqual(KINDS[id]?.[which]);
    expect(sql).not.toMatch(/cascade/i);
    expect(sql).toContain("\nbegin;\n");
    expect(sql.endsWith("\ncommit;\n")).toBe(true);
  });

  test("every function runs with the caller's rights and an empty search path", () => {
    for (const statement of statements(scripts.apply)) {
      const created = statement["CreateFunctionStmt"] as
        { options: { DefElem: Node }[] } | undefined;
      if (created === undefined) continue;
      const options = created.options.map((option) => option.DefElem);
      const security = options.find((option) => option["defname"] === "security");
      expect(security?.["arg"]).toEqual({ Boolean: { boolval: false } });
      const settings = options.filter((option) => option["defname"] === "set");
      expect(settings).toHaveLength(1);
      expect(settings[0]?.["arg"]).toMatchObject({
        VariableSetStmt: { name: "search_path", args: [{ A_Const: { sval: {} } }] },
      });
    }
  });
});

describe("emission", () => {
  test("objects are marked in creation order and dropped in reverse", () => {
    const { apply, remove } = emitShim(set, "auth-helpers");
    const marked = [
      ...apply.matchAll(/^comment on \w+ (\S+) is 'nightwell-shim:auth-helpers:1';$/gm),
    ];
    const dropped = [...remove.matchAll(/^drop \w+ if exists (\S+?)(?: restrict)?;$/gm)];
    const names = ["auth", "auth.uid()", "auth.role()", "auth.email()", "auth.jwt()"];
    expect(marked.map((match) => match[1])).toEqual(names);
    expect(dropped.map((match) => match[1])).toEqual(names.toReversed());
    expect(remove).toContain("drop schema if exists auth restrict;");
    expect(emitShim(set, "roles").remove).toContain("drop role if exists anon;");
  });

  test("a placeholder left unreplaced is refused", () => {
    const broken: ShimSet = { ...set, guard: { ...set.guard, apply: "select @other@;" } };
    expect(() => emitShim(broken, "roles")).toThrow(InputFormatError);
  });

  test("an unknown shim is refused", () => {
    expect(() => emitShim(set, "nothing")).toThrow(InputFormatError);
  });
});
