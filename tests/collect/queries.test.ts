import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  isShippedQuery,
  loadQueries,
  loadReadList,
  parseQuery,
} from "../../src/collect/queries.ts";
import * as statements from "../../src/collect/statements.ts";
import { RuntimeError } from "../../src/model/errors.ts";

// File name to the text `readFileSync` returns for it; every other read reaches the real file.
const replaced = new Map<string, string>();

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    readFileSync: ((path: Parameters<typeof real.readFileSync>[0], ...rest: unknown[]) => {
      const name = String(path).split("/").pop() ?? "";
      return (
        replaced.get(name) ?? (real.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)
      );
    }) as typeof real.readFileSync,
  };
});

afterEach(() => {
  replaced.clear();
});

const HEADER = [
  "-- query: sample",
  "-- purpose: A sample",
  "-- min-server-version: 150000",
  "-- page: keyset",
  "-- deparse: false",
].join("\n");

describe("the shipped queries", () => {
  test("every query file loads with a typed header", () => {
    const files = readdirSync("queries").filter((file) => file.endsWith(".sql"));
    const queries = loadQueries();
    expect(queries.map((query) => `${query.name}.sql`)).toEqual(files.sort());
    expect(queries.find((query) => query.name === "columns")).toMatchObject({
      minServerVersion: 150000,
      page: "keyset",
      deparse: true,
      params: "field-cap",
    });
    expect(queries.find((query) => query.name === "relation-privileges")?.params).toBe(
      "role-names",
    );
    expect(queries.find((query) => query.name === "server")?.page).toBe("single");
    expect(loadQueries()).toBe(queries);
    expect(queries.every(isShippedQuery)).toBe(true);
  });

  test("role-settings caps the total of a role's settings as well as each one", () => {
    const sql = loadQueries().find((query) => query.name === "role-settings")?.sql ?? "";
    // Each element is capped, and the kept ones are bounded by a running total in ascending size, so
    // that a small setting survives a huge sibling; the output keeps the setconfig order (`ord`).
    expect(sql).toContain("octet_length(e.setting) <= $3");
    expect(sql).toContain(
      "sum(pg_catalog.octet_length(e.setting)) over (order by pg_catalog.octet_length(e.setting), e.ord)",
    );
    expect(sql).not.toContain("array_agg");
    expect(sql).toContain("t.running <= $3");
    expect(sql).toContain("order by t.ord");
    // over_cap compares the source total with the kept total: no quadratic `<> all`.
    expect(sql).not.toContain("<> all");
    expect(sql).toContain("unnest(k.kept)");
  });

  test("a parsed header is not shipped: only the loader registers a query", () => {
    const parsed = parseQuery("sample.sql", `${HEADER}\n\nselect 1;`);
    expect(isShippedQuery(parsed)).toBe(false);
    expect(
      isShippedQuery(parseQuery("server.sql", readFileSync("queries/server.sql", "utf8"))),
    ).toBe(false);
    expect(loadQueries().every(isShippedQuery)).toBe(true);
  });

  test("only objects built by the loader count as shipped", () => {
    const forged = { ...loadQueries()[0] };
    expect(isShippedQuery(forged)).toBe(false);
    expect(isShippedQuery("select 1")).toBe(false);
    expect(isShippedQuery(null)).toBe(false);
  });
});

describe("parsing a header", () => {
  test("accepts the documented fields", () => {
    const query = parseQuery("sample.sql", `${HEADER}\n-- params: role-names\n\nselect 1;`);
    expect(query).toMatchObject({ name: "sample", params: "role-names", deparse: false });
    expect(query.sql).toContain("select 1;");
  });

  test.each([
    ["a line that is not a header", `${HEADER}\nselect`],
    ["an unknown key", `${HEADER}\n-- color: red\n\nselect 1`],
    ["a repeated key", `${HEADER}\n-- page: single\n\nselect 1`],
    ["a missing key", "-- query: sample\n\nselect 1"],
    ["a name that differs from the file", HEADER.replace("sample", "other")],
    ["a bad version", HEADER.replace("150000", "soon")],
    ["a bad page", HEADER.replace("keyset", "all")],
    ["a bad deparse", HEADER.replace("false", "maybe")],
    ["a bad params", `${HEADER}\n-- params: anything\n`],
    ["a malformed requires", `${HEADER}\n-- requires: cron.job jobid\n`],
    ["a requires without a schema", `${HEADER}\n-- requires: job (jobid)\n`],
  ])("refuses %s", (_name, text) => {
    expect(() => parseQuery("sample.sql", text)).toThrow(RuntimeError);
  });
});

describe("relation reads", () => {
  test("the relation check accepts only a plain table without children or partitions", () => {
    const sql = readFileSync("queries/relation-check.sql", "utf8");
    expect(sql).toMatch(/c\.relkind = 'r' and not c\.relhassubclass/);
    expect(sql).not.toMatch(/relkind in/);
  });

  const reads = readdirSync("queries")
    .filter((file) => file.endsWith(".sql"))
    .map((file) => parseQuery(file, readFileSync(`queries/${file}`, "utf8")))
    .filter((query) => query.requires !== null);

  test("six queries read a configuration relation", () => {
    expect(reads).toHaveLength(6);
  });

  test.each(reads.map((query) => [query.name, query] as const))(
    "%s reads its configuration relation with ONLY",
    (_name, query) => {
      const { schema, relation } = query.requires ?? { schema: "", relation: "" };
      expect(query.sql).toMatch(new RegExp(`\\bfrom only ${schema}\\.${relation} `));
    },
  );
});

describe("the fixed statement set", () => {
  test("sets row security off in the preamble", () => {
    expect(statements.PREAMBLE).toContain("SET LOCAL row_security = off");
  });

  test("is the statements of R1, nothing else", () => {
    expect([...statements.FIXED_STATEMENTS].sort()).toEqual(
      [
        "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        "SET LOCAL statement_timeout = '15s'",
        "SET LOCAL lock_timeout = '1s'",
        "SET LOCAL idle_in_transaction_session_timeout = '30s'",
        "SET LOCAL search_path = pg_catalog",
        "SET LOCAL row_security = off",
        "SET LOCAL transaction_timeout = '120s'",
        "SAVEPOINT nightwell_page",
        "RELEASE SAVEPOINT nightwell_page",
        "ROLLBACK TO SAVEPOINT nightwell_page",
        "ROLLBACK",
      ].sort(),
    );
    expect(statements.PREAMBLE).toHaveLength(6);
    expect(statements.PAGE_SIZE).toBe(1000);
    expect(statements.DEPARSE_PAGE_SIZE).toBe(200);
    expect(statements.DEADLINE_DEFAULT_MS).toBe(120_000);
  });

  test("reads requires and the field-cap and required-relation params", () => {
    const query = parseQuery(
      "sample.sql",
      `${HEADER}\n-- params: field-cap\n-- requires: cron.job (jobid, command)\n\nselect 1`,
    );
    expect(query.params).toBe("field-cap");
    expect(query.requires).toEqual({
      schema: "cron",
      relation: "job",
      columns: ["jobid", "command"],
    });
    expect(
      parseQuery("sample.sql", `${HEADER}\n-- params: required-relation\n\nselect 1`).params,
    ).toBe("required-relation");
    expect(parseQuery("sample.sql", `${HEADER}\n\nselect 1`).requires).toBeNull();
  });
});

describe("loadReadList", () => {
  test("an allow-list of the wrong shape names allow-list.json", () => {
    replaced.set("allow-list.json", JSON.stringify({ relations: [], functions: [] }));
    expect(() => loadReadList()).toThrow(/allow-list\.json is malformed \(shape\)/);
  });

  test("a deny-list without exceptions names deny-list.json", () => {
    replaced.set("deny-list.json", JSON.stringify({ relations: [], functions: [] }));
    expect(() => loadReadList()).toThrow(/deny-list\.json is malformed \(shape\)/);
  });
});
