import { loadModule, parseSync } from "libpg-query";
import { beforeAll, describe, expect, test } from "vitest";
import { InputFormatError } from "../../src/model/errors.ts";
import { emitShim, type ShimInputs } from "../../src/shims/emit.ts";
import { loadShims, type ShimSet } from "../../src/shims/load.ts";
import { expectGolden } from "../report/golden.ts";

type Node = Record<string, unknown>;

const set = loadShims();

// Synthetic columns and tables; one column's type is not in the list.
const INPUTS: ShimInputs = {
  userColumns: [
    { name: "email", type: "character varying(255)" },
    { name: "created_at", type: "timestamp(3) with time zone" },
    { name: "tags", type: "text[]" },
    { name: "mood", type: "public.mood" },
  ],
  userKeys: [["id"], ["email"], ["tags", "created_at"], ["mood"]],
  policyTables: [
    { schema: "public", name: "notes" },
    { schema: "app", name: "T a" },
  ],
};

// Names that would break out of a script that did not quote them, or be substituted a second time.
const HOSTILE = [
  'a"b',
  "x@id@",
  "@objects@",
  "two\nlines",
  "a--b",
  "$nightwell$",
  ":'x'",
  "it's a \\ back",
  "$nightwell_table$",
  "$nightwell_table$$nightwell_table_1$",
  'q"$nightwell_table$;\ndrop table t;--',
];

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
  "roles-no-bypass": {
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
  "extensions-schema": {
    apply: ["CommentStmt", "CreateSchemaStmt", "DoStmt", "GrantStmt", "TransactionStmt"],
    remove: ["DoStmt", "DropStmt", "TransactionStmt", "VariableSetStmt"],
  },
  "auth-users": {
    apply: [
      "AlterTableStmt",
      "CommentStmt",
      "CreateStmt",
      "DoStmt",
      "GrantStmt",
      "TransactionStmt",
    ],
    remove: ["DoStmt", "DropStmt", "TransactionStmt", "VariableSetStmt"],
  },
  "self-check": {
    apply: [
      "AlterOwnerStmt",
      "CommentStmt",
      "CreateFunctionStmt",
      "DoStmt",
      "GrantStmt",
      "TransactionStmt",
    ],
    remove: ["DoStmt", "DropStmt", "TransactionStmt", "VariableSetStmt"],
  },
  "no-bypass-policies": {
    apply: ["DoStmt", "TransactionStmt"],
    remove: ["DoStmt", "TransactionStmt"],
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

/** The body of each `do` block, as PostgreSQL reads it: a block cut short by a name would differ. */
const blocks = (sql: string): string[] =>
  statements(sql).flatMap((statement) => {
    const block = statement["DoStmt"] as
      { args: { DefElem: { defname: string; arg: { String: { sval: string } } } }[] } | undefined;
    return (block?.args ?? [])
      .filter(({ DefElem }) => DefElem.defname === "as")
      .map(({ DefElem }) => DefElem.arg.String.sval);
  });

/** What PostgreSQL reads from the first string literal that `to_regclass` is given. */
function regclassArgument(body: string): string {
  const literal = /to_regclass\((E?'(?:[^']|'')*')\) is null/.exec(body)?.[1] ?? "";
  const [select] = statements(`select ${literal};`);
  const { targetList } = select?.["SelectStmt"] as {
    targetList: { ResTarget: { val: { A_Const: { sval: { sval: string } } } } }[];
  };
  return targetList[0]?.ResTarget.val.A_Const.sval.sval ?? "";
}

beforeAll(async () => {
  await loadModule();
});

describe.each(set.shims.map((shim) => shim.id))("the scripts of %s", (id) => {
  const scripts = emitShim(set, id, INPUTS);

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

  test("only auth-users leaves columns out, and names them without writing them", () => {
    const { apply, omitted } = emitShim(set, "auth-users", INPUTS);
    expect(omitted).toEqual({ columns: ["mood"], keys: [["mood"]] });
    expect(apply).not.toContain("mood");
    expect(apply).toContain(
      [
        "  id pg_catalog.uuid primary key,",
        '  "created_at" pg_catalog.timestamptz,',
        '  "email" pg_catalog.varchar,',
        '  "tags" pg_catalog.text[],',
        '  constraint users_key_1 unique ("tags", "created_at"),',
        '  constraint users_key_2 unique ("email")',
        ");",
      ].join("\n"),
    );
    expect(emitShim(set, "roles", INPUTS).omitted).toEqual({ columns: [], keys: [] });
  });

  const users = (userColumns: ShimInputs["userColumns"], userKeys: string[][] = []) =>
    emitShim(set, "auth-users", { userColumns, userKeys, policyTables: [] });
  const text = (...names: string[]) => names.map((name) => ({ name, type: "text" }));

  test("id is written only as the key, and a key on it alone adds nothing", () => {
    const { apply } = users([{ name: "id", type: "integer" }], [["id"]]);
    expect(apply).toContain("id pg_catalog.uuid primary key\n);");
    expect(apply).not.toContain("int4");
  });

  test("each set of referenced columns gets one constraint, in its first order", () => {
    const keys = [["b", "a"], ["a", "b"], ["b"], ["a", "id"], ["b"]];
    const { apply, omitted } = users(text("a", "b"), keys);
    expect(omitted).toEqual({ columns: [], keys: [] });
    expect([...apply.matchAll(/constraint (\w+) unique \((.*)\)/g)].map((m) => m.slice(1))).toEqual(
      [
        ["users_key_1", '"b", "a"'],
        ["users_key_2", '"a", "id"'],
        ["users_key_3", '"b"'],
      ],
    );
  });

  test("a key naming a column that is not created is reported, not written", () => {
    const columns = [...text("a"), { name: "m", type: "public.mood" }];
    const { apply, omitted } = users(columns, [["a", "m"], ["gone"]]);
    expect(omitted).toEqual({ columns: ["m"], keys: [["a", "m"], ["gone"]] });
    expect(apply).not.toContain("constraint users_key_");
  });

  test.each(["json", "xml", "json[]", "xml[]"])("a key on a %s column is omitted", (type) => {
    const { apply, omitted } = users([{ name: "c", type }], [["c"]]);
    expect(omitted).toEqual({ columns: [], keys: [["c"]] });
    expect(apply).toContain('"c" pg_catalog.');
    expect(apply).not.toContain("constraint users_key_");
  });

  test("a key of more than 32 columns is omitted", () => {
    const names = Array.from({ length: 33 }, (_, at) => `c${at}`);
    const most = names.slice(1);
    const { apply, omitted } = users(text(...names), [names, most]);
    expect(omitted).toEqual({ columns: [], keys: [names] });
    expect([...apply.matchAll(/constraint users_key_/g)]).toHaveLength(1);
  });

  test("an omitted key takes no number", () => {
    const { apply, omitted } = users(text("b"), [["a"], ["b"]]);
    expect(omitted.keys).toEqual([["a"]]);
    expect(apply).toContain('constraint users_key_1 unique ("b")');
  });

  const long = "é".repeat(32);
  const table = (schema: string, name: string) => () =>
    emitShim(set, "no-bypass-policies", {
      userColumns: [],
      userKeys: [],
      policyTables: [{ schema, name }],
    });

  test.each<[string, () => unknown, string]>([
    ...["tableoid", "xmin", "cmin", "xmax", "cmax", "ctid"].map(
      (name): [string, () => unknown, string] => [
        `the system column ${name}`,
        () => users(text(name)),
        "system column",
      ],
    ),
    ["a system column in a key", () => users([], [["ctid"]]), "system column"],
    ["a long column", () => users(text(long)), 'Shim "auth-users": a name is over 63 bytes'],
    [
      "a long column of an unlisted type",
      () => users([{ name: long, type: "x" }]),
      "over 63 bytes",
    ],
    ["a long column in a key", () => users([], [[long]]), "over 63 bytes"],
    ["a long table", table("public", long), "over 63 bytes"],
    ["a long schema", table(long, "t"), 'Shim "no-bypass-policies": a name is over 63 bytes'],
    ["a column given twice", () => users(text("a", "a")), "given twice"],
    ["id given twice", () => users(text("id", "id")), "given twice"],
    ["a column twice in a key", () => users(text("a"), [["a", "a"]]), "a column twice"],
    ["a key of no column", () => users([], [[]]), "no column"],
  ])("%s is refused", (_, emit, problem) => {
    expect(emit).toThrow(InputFormatError);
    expect(emit).toThrow(problem);
    expect(emit).not.toThrow(long);
  });

  test("63 bytes are accepted", () => {
    expect(users(text(`${"é".repeat(31)}a`)).apply).toContain("pg_catalog.text");
  });

  test("columns that the user table refuses do not stop another shim", () => {
    const inputs: ShimInputs = { ...INPUTS, userColumns: text("ctid"), userKeys: [[]] };
    expect(() => emitShim(set, "roles", inputs)).not.toThrow();
  });

  test("hostile names are quoted once and never substituted again", () => {
    const inputs: ShimInputs = {
      userColumns: HOSTILE.map((name) => ({ name, type: "text" })),
      userKeys: HOSTILE.map((name) => [name]),
      policyTables: HOSTILE.map((name) => ({ schema: name, name })),
    };
    const users = emitShim(set, "auth-users", inputs).apply;
    const policies = emitShim(set, "no-bypass-policies", inputs).apply;
    for (const name of HOSTILE) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      expect(users).toContain(`  ${quoted} pg_catalog.text`);
    }
    expect(statements(users)).toHaveLength(statements(emitShim(set, "auth-users").apply).length);
    // The guard's block, then one for each table, and nothing a name added outside them.
    const [, ...each] = blocks(policies);
    expect(statements(policies)).toHaveLength(HOSTILE.length + 3);
    expect(each).toHaveLength(HOSTILE.length);
    const names = HOSTILE.map((name) => `"${name.replaceAll('"', '""')}"`);
    const tables = names.map((quoted) => `${quoted}.${quoted}`);
    expect(each.map(regclassArgument).sort()).toEqual([...tables].sort());
    for (const body of each) {
      const table = regclassArgument(body);
      expect(body).toContain(`create policy nightwell_service_role on ${table} for all`);
      expect(body).toContain(`comment on policy nightwell_service_role on ${table} is`);
    }
  });

  test("the policies are written one table each, sorted", () => {
    const { apply } = emitShim(set, "no-bypass-policies", INPUTS);
    const tables = [...apply.matchAll(/^\s*create policy \w+ on (.+) for all /gm)];
    expect(tables.map((match) => match[1])).toEqual(['"app"."T a"', '"public"."notes"']);
  });

  test("the policies are not emitted for no table", () => {
    expect(() => emitShim(set, "no-bypass-policies")).toThrow(InputFormatError);
  });

  test("a placeholder left unreplaced is refused", () => {
    const broken: ShimSet = { ...set, guard: { ...set.guard, apply: "select @other@;" } };
    expect(() => emitShim(broken, "roles")).toThrow(InputFormatError);
  });

  test("an unknown shim is refused", () => {
    expect(() => emitShim(set, "nothing")).toThrow(InputFormatError);
  });
});
