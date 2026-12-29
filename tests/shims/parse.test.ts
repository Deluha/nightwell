import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// Every file written for a selection parses, holds only allowed statements and keeps scanned names out
// of its comments.
import { readFileSync } from "node:fs";
import { loadModule, parseSync, scanSync } from "libpg-query";
import { beforeAll, describe, expect, test } from "vitest";
import { analyze, loadRulePack, parseSnapshot } from "../../src/index.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { loadShims } from "../../src/shims/load.ts";
import { selectShims } from "../../src/shims/select.ts";
import { planShims, type WritePlan } from "../../src/shims/write-plan.ts";
import { writeOutputDirectory } from "../../src/cli/files.ts";
import { tempDir } from "../cli/harness.ts";
import { relation } from "../engine/build.ts";
import { SNAPSHOT_VARIANTS } from "../snapshots/paths.ts";
import {
  dependency,
  foreignKey,
  MANAGED,
  snapshotWith,
  toFunction,
  toUserColumn,
  userTable,
} from "./build.ts";

const ALLOWED = [
  "AlterOwnerStmt",
  "AlterTableStmt",
  "CommentStmt",
  "CreateFunctionStmt",
  "CreatePolicyStmt",
  "CreateSchemaStmt",
  "CreateStmt",
  "DoStmt",
  "DropRoleStmt",
  "DropStmt",
  "GrantRoleStmt",
  "GrantStmt",
  "TransactionStmt",
  "VariableSetStmt",
];

const set = loadShims();
const pack = loadRulePack();

// Names that would end a quote, a comment or a body if one were written unquoted.
const HOSTILE = [
  'zq"; drop role anon; --',
  "zq\nselect 1",
  "zq */ x /*",
  "zq$nightwell$",
  "zq@id@",
  "zq'x",
];

function hostile(): CatalogSnapshot {
  return snapshotWith({
    relations: [
      userTable(Object.fromEntries(HOSTILE.map((name) => [name, "text"]))),
      ...HOSTILE.map((name) => relation(name, name, { rls_enabled: true })),
    ],
    constraints: HOSTILE.map((name, at) =>
      foreignKey(name, "", {
        definition: {
          tokens: [
            { t: "keyword", v: "references" },
            { t: "identifier", v: "auth" },
            { t: "punctuation", v: "." },
            { t: "identifier", v: "users" },
            { t: "punctuation", v: "(" },
            { t: "identifier", v: `"${HOSTILE[at]?.replaceAll('"', '""')}"` },
            { t: "punctuation", v: ")" },
          ],
        },
      }),
    ),
    dependencies: [
      dependency(toFunction("auth", "uid")),
      ...HOSTILE.map((name) => dependency(toUserColumn(name))),
    ],
  });
}

function plan(snapshot: CatalogSnapshot, noBypassRole: boolean): WritePlan {
  const selection = selectShims(set, snapshot, analyze(snapshot, pack), {
    noBypassRole,
    managedSchemas: MANAGED,
  });
  return planShims(set, selection, { version: "0", coverageComplete: true });
}

type Statement = Record<string, unknown>;

const statements = (sql: string): Statement[] =>
  (parseSync(sql) as { stmts: { stmt: Statement }[] }).stmts.map(({ stmt }) => stmt);

const tokens = (sql: string) =>
  (scanSync(sql) as { tokens: { text: string; tokenName: string }[] }).tokens;

/** The comments of a script and of the bodies it holds. */
function comments(sql: string): string[] {
  return tokens(sql).flatMap(({ text, tokenName }) => {
    if (tokenName === "SQL_COMMENT" || tokenName === "C_COMMENT") return [text];
    const body = /^(\$\w*\$)([\s\S]*)\1$/.exec(text)?.[2];
    return body === undefined ? [] : comments(body);
  });
}

const scripts = (one: WritePlan) => one.files.filter(({ name }) => name.endsWith(".sql"));

beforeAll(async () => {
  await loadModule();
});

const fixture = (): CatalogSnapshot =>
  parseSnapshot(readFileSync(SNAPSHOT_VARIANTS[17].snapshot, "utf8"));

describe.each([
  ["the fixture", fixture],
  ["a hostile snapshot", hostile],
])("the files written for %s", (_, snapshot) => {
  test.each([false, true])("parse to allowed statements (no bypass role: %s)", (noBypass) => {
    const files = scripts(plan(snapshot(), noBypass));
    expect(files.length).toBeGreaterThan(0);
    for (const { text } of files) {
      const kinds = statements(text).map((statement) => Object.keys(statement)[0] ?? "");
      expect(ALLOWED).toEqual(expect.arrayContaining(kinds));
    }
  });
});

describe("comments", () => {
  test.each([false, true])("hold no scanned name (no bypass role: %s)", (noBypass) => {
    const written = plan(hostile(), noBypass);
    expect(written.output.shims.map(({ id }) => id)).toContain("auth-users");
    for (const { text } of scripts(written)) {
      for (const comment of comments(text)) expect(comment).not.toContain("zq");
    }
    // The names are written, as identifiers.
    const all = scripts(written)
      .map(({ text }) => text)
      .join("");
    expect(all).toContain('"zq""; drop role anon; --"');
  });

  test("of the fixture's files name none of its tables", () => {
    const names = fixture()
      .relations.filter(({ schema }) => !MANAGED.includes(schema))
      .map(({ schema, name }) => `${schema}.${name}`);
    for (const { text } of scripts(plan(fixture(), true))) {
      for (const comment of comments(text)) {
        for (const name of names) expect(comment).not.toContain(name);
      }
    }
  });
});

test("the index is written last, so a directory that holds it holds the whole set", () => {
  const { files } = plan(hostile(), false);
  expect(files.length).toBeGreaterThan(1);
  expect(files.at(-1)?.name).toBe("index.json");
});

test("nothing is written when a later target is taken", () => {
  const directory = tempDir();
  writeFileSync(join(directory, "b"), "kept");
  const files = [
    { name: "a", text: "1" },
    { name: "b", text: "2" },
  ];
  expect(() => {
    writeOutputDirectory(directory, files, () => false, false);
  }).toThrow();
  expect(readdirSync(directory)).toEqual(["b"]);
});
