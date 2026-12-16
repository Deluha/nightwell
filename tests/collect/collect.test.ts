import { beforeEach, describe, expect, test, vi } from "vitest";
import { collectSnapshot } from "../../src/collect/collect.ts";
import type { Row, Session } from "../../src/collect/connection.ts";
import { loadQueries, type ShippedQuery } from "../../src/collect/queries.ts";
import { ConnectionError, RuntimeError, StatementFailure } from "../../src/model/errors.ts";
import * as statements from "../../src/collect/statements.ts";
import { canonicalBytes } from "../../src/model/canonical.ts";

const opened = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../../src/collect/connection.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../src/collect/connection.ts")>()),
  openSession: opened.open,
}));

type Answer = (params: readonly unknown[] | undefined) => Row[] | Error;

interface Sent {
  sql: string;
  params: readonly unknown[] | undefined;
  maxRows: number | undefined;
}

const POSTURE_ROW = {
  superuser: false,
  bypass_rls: false,
  owns_user_tables: false,
  can_write: false,
};

const CHECK_PASSES = { present: true, readable: true, row_security_applies: false };

function fakeSession(given: Record<string, Answer>, sent: Sent[]) {
  const answers: Record<string, Answer> = {
    "connecting-role": () => [POSTURE_ROW],
    "relation-check": () => [CHECK_PASSES],
    ...given,
  };
  const close = vi.fn(() => Promise.resolve());
  const session: Session = {
    tls: "none",
    platformHost: false,
    run: (statement: string | ShippedQuery, params?: readonly unknown[], maxRows?: number) => {
      const sql = typeof statement === "string" ? statement : statement.name;
      sent.push({ sql, params, maxRows });
      const answer = answers[sql]?.(params) ?? [];
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    close,
  };
  return { session, close };
}

const options = {
  connectionString: "postgresql://u:pw@localhost/d",
  keptStrings: { exact: [], prefix: [] },
  roleNames: ["anon", "authenticated"],
  keptSettingValues: [],
  toolVersion: "1.2.3",
};

const server = (version: number): Record<string, Answer> => ({
  server: () => [{ server_version_num: version }],
});

let sent: Sent[];
beforeEach(() => {
  sent = [];
  opened.open.mockReset();
});

async function collect(
  answers: Record<string, Answer>,
  extra: Partial<typeof options> & Record<string, unknown> = {},
) {
  const fake = fakeSession(answers, sent);
  opened.open.mockResolvedValue(fake.session);
  const snapshot = await collectSnapshot({ ...options, ...extra });
  return { snapshot, ...fake };
}

describe("collectSnapshot", () => {
  test("sends the preamble, the server query, the transaction timeout on 17, then pages in savepoints, then rolls back", async () => {
    const { snapshot, close } = await collect({
      ...server(170012),
      schemas: (params) =>
        params?.[0] === "0" ? [{ page_key: "5", name: "s", owner: "o", extension: null }] : [],
    });
    const names = sent.map((s) => s.sql);
    expect(names.slice(0, 8)).toEqual([
      ...statements.PREAMBLE,
      "server",
      statements.SET_TRANSACTION_TIMEOUT,
    ]);
    expect(names.at(-1)).toBe(statements.ROLLBACK);
    const at = names.indexOf("schemas");
    expect(names.slice(at - 1, at + 2)).toEqual([
      statements.SAVEPOINT,
      "schemas",
      statements.RELEASE_SAVEPOINT,
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(snapshot.header).toMatchObject({
      tool_version: "1.2.3",
      server_version_num: 170012,
      label: null,
    });
    expect(snapshot.schemas).toHaveLength(1);
    expect(snapshot.coverage.every((c) => c.status === "complete")).toBe(true);
    expect(snapshot.coverage.find((c) => c.query === "schemas")?.rows).toBe(1);
    expect(snapshot.coverage.map((c) => c.query)).toContain("server");
  });

  test("deparse queries run after all the others; single-page queries take no parameters", async () => {
    await collect(server(170012));
    const order = sent.map((s) => s.sql).filter((sql) => loadQueries().some((q) => q.name === sql));
    const deparse = new Set(
      loadQueries()
        .filter((q) => q.deparse)
        .map((q) => q.name),
    );
    const firstDeparse = order.findIndex((name) => deparse.has(name));
    expect(order.slice(firstDeparse).every((name) => deparse.has(name))).toBe(true);
    expect(order.slice(0, firstDeparse).some((name) => deparse.has(name))).toBe(false);
    expect(sent.find((s) => s.sql === "database-grants")?.params).toBeUndefined();
    expect(sent.find((s) => s.sql === "schemas")?.params).toEqual(["0", 1000]);
    expect(sent.find((s) => s.sql === "columns")?.params).toEqual(["0", 200, 1024 * 1024]);
    expect(sent.find((s) => s.sql === "routine-privileges")?.params).toEqual([
      "0",
      1000,
      ["anon", "authenticated"],
    ]);
  });

  test("below PostgreSQL 17 the transaction timeout is not sent; below the minimum every query is relation-absent", async () => {
    await collect(server(160004));
    expect(sent.map((s) => s.sql)).not.toContain(statements.SET_TRANSACTION_TIMEOUT);
    sent = [];
    const { snapshot } = await collect(server(140000));
    expect(sent.some((s) => s.sql === "schemas")).toBe(false);
    expect(snapshot.coverage.find((c) => c.query === "schemas")).toEqual({
      query: "schemas",
      status: "relation-absent",
      rows: 0,
      detail: null,
    });
    expect(snapshot.coverage.find((c) => c.query === "server")?.status).toBe("complete");
  });

  test("keyset paging feeds back the last page key until a page has no rows", async () => {
    const pages: unknown[][] = [];
    const rows = (from: number, count: number): Row[] =>
      Array.from({ length: count }, (_, i) => ({
        page_key: String(from + i),
        name: `s${String(from + i)}`,
        owner: "o",
        extension: null,
      }));
    const { snapshot } = await collect({
      ...server(170012),
      schemas: (params) => {
        pages.push([...(params ?? [])]);
        return pages.length === 1
          ? rows(1, 1000)
          : pages.length === 2
            ? rows(1001, 1000)
            : pages.length === 3
              ? rows(2001, 3)
              : [];
      },
    });
    expect(pages).toEqual([
      ["0", 1000],
      ["1000", 1000],
      ["2000", 1000],
      ["2003", 1000],
    ]);
    expect(snapshot.schemas).toHaveLength(2003);
    expect(snapshot.coverage.find((c) => c.query === "schemas")?.rows).toBe(2003);
  });

  test.each([7, 1000])(
    "a key without rows (an empty ACL at key %i) does not end paging early",
    async (empty) => {
      const functions = 1500;
      const asked: unknown[][] = [];
      const { snapshot } = await collect({
        ...server(170012),
        "function-grants": (params) => {
          asked.push([...(params ?? [])]);
          const after = Number(params?.[0]);
          const size = Number(params?.[1]);
          const keys = Array.from(
            { length: Math.min(size, functions - after) },
            (_, i) => after + i + 1,
          );
          return keys
            .filter((key) => key !== empty)
            .map((key) => ({
              page_key: String(key),
              schema_name: "s",
              name: `f${String(key)}`,
              arguments: "",
              grantor: "o",
              grantee: "g",
              privilege: "EXECUTE",
              grantable: false,
            }));
        },
      });
      expect(snapshot.grants).toHaveLength(functions - 1);
      expect(snapshot.grants.some((g) => g.name === "f1500")).toBe(true);
      expect(snapshot.coverage.find((c) => c.query === "function-grants")).toEqual({
        query: "function-grants",
        status: "complete",
        rows: functions - 1,
        detail: null,
      });
      expect(asked.at(-1)).toEqual([String(functions), 1000]);
    },
  );

  test("a keyset that does not advance is recorded as partial", async () => {
    const { snapshot } = await collect({
      ...server(170012),
      schemas: () =>
        Array.from({ length: 1000 }, (_, i) => ({
          page_key: String((i + 1) % 1000),
          name: `s${String(i)}`,
          owner: "o",
          extension: null,
        })),
    });
    expect(snapshot.coverage.find((c) => c.query === "schemas")).toMatchObject({
      status: "partial",
      detail: "XX000",
    });
  });

  test.each([
    ["42501", "no-privilege", null],
    ["55P03", "lock-timeout", null],
    ["57014", "partial", null],
    ["22012", "partial", "22012"],
  ])("SQLSTATE %s is recorded as %s", async (sqlstate, status, detail) => {
    const { snapshot } = await collect({
      ...server(170012),
      roles: () => new StatementFailure(sqlstate),
    });
    expect(snapshot.coverage.find((c) => c.query === "roles")).toEqual({
      query: "roles",
      status,
      rows: 0,
      detail,
    });
    expect(sent.map((s) => s.sql)).toContain(statements.ROLLBACK_TO_SAVEPOINT);
    expect(sent.find((s) => s.sql === "schemas")).toBeDefined();
    expect(snapshot.coverage.filter((c) => c.status !== "complete")).toHaveLength(1);
  });

  test("rows of the pages read before a failure are kept", async () => {
    let calls = 0;
    const { snapshot } = await collect({
      ...server(170012),
      schemas: () => {
        calls++;
        if (calls === 2) return new StatementFailure("57014");
        return Array.from({ length: 1000 }, (_, i) => ({
          page_key: String(i + 1),
          name: `s${String(i)}`,
          owner: "o",
          extension: null,
        }));
      },
    });
    expect(snapshot.schemas).toHaveLength(1000);
    expect(snapshot.coverage.find((c) => c.query === "schemas")).toMatchObject({
      status: "partial",
      rows: 1000,
    });
  });

  test("a connection error ends the scan, rolls back and closes", async () => {
    const fake = fakeSession(
      {
        ...server(170012),
        roles: () => new ConnectionError("The connection to the database failed.", "other"),
      },
      sent,
    );
    opened.open.mockResolvedValue(fake.session);
    await expect(collectSnapshot(options)).rejects.toBeInstanceOf(ConnectionError);
    expect(sent.at(-1)?.sql).toBe(statements.ROLLBACK);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  describe("a statement failure that no coverage entry records", () => {
    const refused =
      "The database refused a statement the scan needs, so the scan stopped; check the user of the connection and the server.";

    async function failure(answers: Record<string, Answer>): Promise<unknown> {
      const fake = fakeSession({ ...server(170012), ...answers }, sent);
      opened.open.mockResolvedValue(fake.session);
      const error: unknown = await collectSnapshot(options).catch((caught: unknown) => caught);
      expect(fake.close).toHaveBeenCalledTimes(1);
      expect(sent.at(-1)?.sql).toBe(statements.ROLLBACK);
      return error;
    }

    test("a failed ROLLBACK TO SAVEPOINT is a runtime error of fixed wording; the session is closed", async () => {
      const error = await failure({
        roles: () => new StatementFailure("57014"),
        [statements.ROLLBACK_TO_SAVEPOINT]: () => new StatementFailure("25P02"),
      });
      expect(error).toBeInstanceOf(RuntimeError);
      expect(error).not.toBeInstanceOf(StatementFailure);
      expect((error as Error).message).toBe(refused);
    });

    test("a refused preamble statement or server query reads the same", async () => {
      for (const statement of [statements.PREAMBLE[0], "server"]) {
        sent = [];
        const error = await failure({ [statement]: () => new StatementFailure("42501") });
        expect(error).not.toBeInstanceOf(StatementFailure);
        expect((error as Error).message).toBe(refused);
      }
    });
  });

  describe("a lock timeout", () => {
    const lock = "55P03";

    test("on the relation check is a lock-timeout gap for that relation; the scan goes on", async () => {
      const { snapshot } = await collect({
        ...server(170012),
        "relation-check": () => new StatementFailure(lock),
        schemas: () => [],
      });
      expect(snapshot.coverage.find((c) => c.query === "cron-jobs")).toEqual({
        query: "cron-jobs",
        status: "lock-timeout",
        rows: 0,
        detail: null,
      });
      expect(sent.find((s) => s.sql === "cron-jobs")).toBeUndefined();
      expect(sent.find((s) => s.sql === "schemas")).toBeDefined();
      expect(sent.map((s) => s.sql)).toContain(statements.ROLLBACK_TO_SAVEPOINT);
    });

    test("on a configuration relation's read is a lock-timeout gap for that relation", async () => {
      const { snapshot } = await collect({
        ...server(170012),
        "cron-jobs": () => new StatementFailure(lock),
      });
      expect(snapshot.coverage.find((c) => c.query === "cron-jobs")?.status).toBe("lock-timeout");
      expect(snapshot.coverage.find((c) => c.query === "schemas")?.status).toBe("complete");
    });

    test.each([
      ["the server query", "server"],
      ["the posture query", "connecting-role"],
      ["the preamble", statements.PREAMBLE[0]],
    ])("on %s stops the scan with a message that names the lock", async (_name, statement) => {
      const fake = fakeSession(
        { ...server(170012), [statement]: () => new StatementFailure(lock) },
        sent,
      );
      opened.open.mockResolvedValue(fake.session);
      const error: unknown = await collectSnapshot(options).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RuntimeError);
      expect(error).not.toBeInstanceOf(StatementFailure);
      expect((error as Error).message).toContain(`${statements.LOCK_TIMEOUT} lock timeout`);
      expect(fake.close).toHaveBeenCalledTimes(1);
    });
  });

  describe("limits", () => {
    const schemaPages = (total: number): Answer => {
      let sentRows = 0;
      return () => {
        const size = Math.min(statements.PAGE_SIZE, total - sentRows);
        return Array.from({ length: size }, () => ({
          page_key: String(++sentRows),
          name: `s${String(sentRows)}`,
          owner: "o",
          extension: null,
        }));
      };
    };

    test("a query past the row cap stops paging, keeps the rows up to the cap and is limit-exceeded", async () => {
      const { snapshot } = await collect({
        ...server(170012),
        schemas: schemaPages(statements.MAX_ROWS_PER_QUERY + 1),
      });
      expect(snapshot.schemas).toHaveLength(statements.MAX_ROWS_PER_QUERY);
      expect(snapshot.coverage.find((c) => c.query === "schemas")).toEqual({
        query: "schemas",
        status: "limit-exceeded",
        rows: statements.MAX_ROWS_PER_QUERY,
        detail: "row limit",
      });
    });

    // Rows are sized by an unused `pad` field, so the budget is spent without growing the snapshot.
    // One shared string serves every pad; a slice of it costs no memory of its own.
    const PAD = "x".repeat(1_100_000);
    const FILLERS = 270;
    type Make = (i: number, pad: string) => Row;
    const schemaRow: Make = (i, pad) => ({
      page_key: String(i + 1),
      name: `s${String(i)}`,
      owner: "o",
      extension: null,
      pad,
    });
    const queueRow: Make = (i, pad) => ({
      name: `q${String(i)}`,
      unlogged: false,
      partitioned: false,
      pad,
    });
    const sizedRow = (make: Make, i: number, size: number): Row =>
      make(i, PAD.slice(0, size - canonicalBytes(make(i, ""))));
    const bytesOf = (rows: readonly Row[]): number =>
      rows.reduce((sum, row) => sum + canonicalBytes(row), 0);
    // `total` rows, of which the first `at` hold exactly `spent` bytes of canonical JSON (the 270
    // just before `at` carry nearly all of it), so the row at `at` is the one that crosses a budget
    // of `spent`.
    const crossingRows = (make: Make, total: number, at: number, spent: number): Row[] => {
      const rows = Array.from({ length: total }, (_, i) => make(i, ""));
      const first = at - FILLERS;
      const left = spent - bytesOf(rows.slice(0, first));
      const each = Math.floor(left / FILLERS);
      for (let k = 0; k < FILLERS; k++) {
        const size = k === FILLERS - 1 ? left - each * (FILLERS - 1) : each;
        rows[first + k] = sizedRow(make, first + k, size);
      }
      return rows;
    };
    // A keyset answer that serves `rows` in pages and counts its calls.
    const pagesOf = (rows: readonly Row[], perPage: number): Answer & { calls: () => number } => {
      let sentRows = 0;
      let calls = 0;
      const answer = () => {
        calls++;
        const page = rows.slice(sentRows, sentRows + perPage);
        sentRows += page.length;
        return page;
      };
      return Object.assign(answer, { calls: () => calls });
    };
    const coverageOf = (snapshot: { coverage: readonly { query: string }[] }, name: string) =>
      snapshot.coverage.find((c) => c.query === name);

    test("routines whose bodies are redacted stay complete although their rows as read are large", async () => {
      const body = `select '${"x".repeat(1_000_000)}'`;
      const rows = Array.from({ length: 70 }, (_, i) => ({
        page_key: String(i + 1),
        schema_name: "s",
        name: `f${String(i)}`,
        arguments: "",
        kind: "f",
        language: "sql",
        security_definer: false,
        owner: "o",
        settings: null,
        result: "void",
        body,
        sql_body: null,
        extension: null,
      }));
      const { snapshot } = await collect({ ...server(170012), routines: pagesOf(rows, 10) });
      expect(coverageOf(snapshot, "routines")).toMatchObject({ status: "complete", rows: 70 });
      expect(snapshot.routines).toHaveLength(70);
    }, 30_000);

    test("a query whose rows cross the byte budget stops paging, keeps the rows within it and is limit-exceeded", async () => {
      const rowsWithin = Math.floor(statements.MAX_BYTES_PER_QUERY / 1_000_000);
      const answer = pagesOf(
        Array.from({ length: rowsWithin + 50 }, (_, i) => sizedRow(schemaRow, i, 1_000_000)),
        10,
      );
      const { snapshot } = await collect({ ...server(170012), schemas: answer });
      expect(coverageOf(snapshot, "schemas")).toEqual({
        query: "schemas",
        status: "limit-exceeded",
        rows: rowsWithin,
        detail: "byte limit",
      });
      // The page that holds the crossing row is the last one asked for.
      expect(answer.calls()).toBe(Math.ceil((rowsWithin + 1) / 10));
    });

    test.each([
      [0, "complete", FILLERS, null],
      [1, "limit-exceeded", FILLERS - 1, "byte limit"],
    ])("rows of the byte budget plus %i byte(s) are %s", async (extra, status, rows, detail) => {
      const all = crossingRows(schemaRow, FILLERS, FILLERS, statements.MAX_BYTES_PER_QUERY + extra);
      const { snapshot } = await collect({ ...server(170012), schemas: pagesOf(all, 10) });
      expect(coverageOf(snapshot, "schemas")).toEqual({ query: "schemas", status, rows, detail });
    });

    // One page holds the row past the row cap and the row that crosses the budget; the first limit
    // reached in row order is reported.
    test.each([
      [statements.MAX_ROWS_PER_QUERY, statements.MAX_ROWS_PER_QUERY, "row limit"],
      [statements.MAX_ROWS_PER_QUERY - 1, statements.MAX_ROWS_PER_QUERY - 1, "byte limit"],
    ])(
      "a keyset page crossing the budget at row %i keeps %i rows and reports the %s",
      async (at, rows, detail) => {
        const all = crossingRows(
          schemaRow,
          statements.MAX_ROWS_PER_QUERY + 100,
          at,
          statements.MAX_BYTES_PER_QUERY,
        );
        const { snapshot } = await collect({ ...server(170012), schemas: pagesOf(all, 300) });
        expect(coverageOf(snapshot, "schemas")).toEqual({
          query: "schemas",
          status: "limit-exceeded",
          rows,
          detail,
        });
      },
      30_000,
    );

    test("a single-page query whose rows cross the byte budget keeps the rows within it", async () => {
      const all = crossingRows(queueRow, FILLERS + 5, FILLERS, statements.MAX_BYTES_PER_QUERY);
      const { snapshot } = await collect({ ...server(170012), queues: () => all });
      expect(coverageOf(snapshot, "queues")).toEqual({
        query: "queues",
        status: "limit-exceeded",
        rows: FILLERS,
        detail: "byte limit",
      });
    });

    test("a single-page read crossing the budget before the row cap reports the byte limit", async () => {
      const all = crossingRows(
        queueRow,
        statements.MAX_ROWS_PER_QUERY + 1,
        statements.MAX_ROWS_PER_QUERY - 1,
        statements.MAX_BYTES_PER_QUERY,
      );
      const { snapshot } = await collect({ ...server(170012), queues: () => all });
      expect(coverageOf(snapshot, "queues")).toEqual({
        query: "queues",
        status: "limit-exceeded",
        rows: statements.MAX_ROWS_PER_QUERY - 1,
        detail: "byte limit",
      });
    }, 30_000);

    test("a single-page query over the row cap reports the row limit, not rows read past it", async () => {
      const all = crossingRows(
        queueRow,
        statements.MAX_ROWS_PER_QUERY + 1,
        statements.MAX_ROWS_PER_QUERY,
        statements.MAX_BYTES_PER_QUERY,
      );
      const { snapshot } = await collect({ ...server(170012), queues: () => all });
      expect(coverageOf(snapshot, "queues")).toEqual({
        query: "queues",
        status: "limit-exceeded",
        rows: statements.MAX_ROWS_PER_QUERY,
        detail: "row limit",
      });
    }, 30_000);

    test("a query of exactly the row cap is complete", async () => {
      const { snapshot } = await collect({
        ...server(170012),
        schemas: schemaPages(statements.MAX_ROWS_PER_QUERY),
      });
      expect(snapshot.schemas).toHaveLength(statements.MAX_ROWS_PER_QUERY);
      expect(snapshot.coverage.find((c) => c.query === "schemas")?.status).toBe("complete");
    });

    test.each(["buckets", "cron-jobs", "queues", "vault-secrets", "security-labels"])(
      "the single-page query %s is bounded at one row past the cap, and the rows up to the cap are kept",
      async (name) => {
        const { snapshot } = await collect({
          ...server(170012),
          [name]: () =>
            Array.from({ length: statements.MAX_ROWS_PER_QUERY + 1 }, (_, i) => ({
              id: String(i),
              name: `n${String(i)}`,
              job_id: String(i),
              job_name: `j${String(i)}`,
              schedule: "* * * * *",
              active: true,
              command: "select 1",
            })),
        });
        const read = sent.find((s) => s.sql === name);
        expect(read?.maxRows).toBe(statements.MAX_ROWS_PER_QUERY + 1);
        expect(snapshot.coverage.find((c) => c.query === name)).toEqual({
          query: name,
          status: "limit-exceeded",
          rows: statements.MAX_ROWS_PER_QUERY,
          detail: "row limit",
        });
      },
      // Each case builds 200,001 rows (the row cap plus one), which is slow on CI runners.
      30_000,
    );

    test("a single-page query of exactly the row cap is complete", async () => {
      const { snapshot } = await collect({
        ...server(170012),
        queues: () =>
          Array.from({ length: statements.MAX_ROWS_PER_QUERY }, (_, i) => ({
            name: `q${String(i)}`,
            unlogged: false,
            partitioned: false,
          })),
      });
      expect(snapshot.coverage.find((c) => c.query === "queues")).toMatchObject({
        status: "complete",
        rows: statements.MAX_ROWS_PER_QUERY,
      });
    });

    test("a snapshot over the document cap stops the scan with a runtime error", async () => {
      let page = 0;
      const fake = fakeSession(
        {
          ...server(170012),
          schemas: () =>
            page++ === 0
              ? Array.from({ length: 70 }, (_, i) => ({
                  page_key: String(i + 1),
                  name: "x".repeat(1024 * 1024),
                  owner: "o",
                  extension: null,
                }))
              : [],
        },
        sent,
      );
      opened.open.mockResolvedValue(fake.session);
      const error: unknown = await collectSnapshot(options).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RuntimeError);
      expect((error as Error).message).toContain("larger than 64 MiB");
      expect(fake.close).toHaveBeenCalledTimes(1);
    });
  });

  test("the connecting role's posture is carried into the header, with no role name", async () => {
    const row = { superuser: true, bypass_rls: false, owns_user_tables: true, can_write: false };
    const { snapshot } = await collect({ ...server(170012), "connecting-role": () => [row] });
    expect(snapshot.header.connecting_role).toEqual(row);
    expect(snapshot.coverage.find((c) => c.query === "connecting-role")?.status).toBe("complete");
  });

  test("a posture that cannot be read stops the scan; no snapshot lacks the field", async () => {
    const unreadable = "The database did not report what the connecting role may do";
    const cases: [Row[] | Error, string][] = [
      [[], unreadable],
      [[{ superuser: true }], unreadable],
      [new StatementFailure("57014"), "The database refused a statement the scan needs"],
    ];
    for (const [answer, message] of cases) {
      const fake = fakeSession({ ...server(170012), "connecting-role": () => answer }, sent);
      opened.open.mockResolvedValue(fake.session);
      const refusal = expect(collectSnapshot(options)).rejects;
      await refusal.toBeInstanceOf(RuntimeError);
      await refusal.toThrow(message);
      expect(fake.close).toHaveBeenCalledTimes(1);
    }
  });

  test("a server that reports no version is refused", async () => {
    const fake = fakeSession({ server: () => [{ server_version_num: "x" }] }, sent);
    opened.open.mockResolvedValue(fake.session);
    await expect(collectSnapshot(options)).rejects.toBeInstanceOf(RuntimeError);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  test("the signal, the deadline and the label are passed on", async () => {
    const signal = new AbortController().signal;
    const { snapshot } = await collect(server(170012), { signal, deadlineMs: 5000, label: "demo" });
    expect(opened.open).toHaveBeenCalledWith(options.connectionString, {
      signal,
      deadlineMs: 5000,
    });
    expect(snapshot.header.label).toBe("demo");
    await collect(server(170012));
    expect(opened.open).toHaveBeenLastCalledWith(options.connectionString, { deadlineMs: 120_000 });
  });
  describe("the relation pre-check", () => {
    const outcomes = [
      [
        "absent",
        { present: false, readable: false, row_security_applies: false },
        "relation-absent",
      ],
      [
        "no-privilege",
        { present: true, readable: false, row_security_applies: false },
        "no-privilege",
      ],
      [
        "row-filtered",
        { present: true, readable: true, row_security_applies: true },
        "row-filtered",
      ],
    ] as const;

    test.each(outcomes)(
      "%s: a named gap, and the relation is never read",
      async (_n, check, status) => {
        const { snapshot } = await collect({
          ...server(170012),
          "relation-check": () => [check],
          "cron-jobs": () => [
            {
              job_id: "1",
              job_name: null,
              schedule: "* * * * *",
              active: true,
              over_cap: false,
              command: "select 1",
            },
          ],
        });
        expect(sent.map((s) => s.sql)).not.toContain("cron-jobs");
        const entry = snapshot.coverage.find((c) => c.query === "cron-jobs");
        expect(entry).toEqual({ query: "cron-jobs", status, rows: 0, detail: null });
        expect(snapshot.cron_jobs).toEqual([]);
        expect(snapshot.coverage.map((c) => c.query)).not.toContain("relation-check");
      },
    );

    test("a failed check rolls back its savepoint, never sends the guarded query and names the gap", async () => {
      const { snapshot } = await collect({
        ...server(170012),
        "relation-check": () => new StatementFailure("58030"),
      });
      const names = sent.map((s) => s.sql);
      expect(names).toContain(statements.ROLLBACK_TO_SAVEPOINT);
      expect(names).not.toContain("cron-jobs");
      expect(snapshot.coverage.find((c) => c.query === "cron-jobs")).toEqual({
        query: "cron-jobs",
        status: "partial",
        rows: 0,
        detail: "58030",
      });
    });

    test("a malformed check row is a partial gap with XX000 and the query is never sent", async () => {
      const { snapshot } = await collect({
        ...server(170012),
        "relation-check": () => [{ present: "yes", readable: true, row_security_applies: false }],
      });
      expect(sent.map((s) => s.sql)).not.toContain("cron-jobs");
      expect(snapshot.coverage.find((c) => c.query === "cron-jobs")).toEqual({
        query: "cron-jobs",
        status: "partial",
        rows: 0,
        detail: "XX000",
      });
    });

    test("read: the check is sent with schema, relation and columns, then the query reads", async () => {
      const { snapshot } = await collect({
        ...server(170012),
        "cron-jobs": () => [
          {
            job_id: "1",
            job_name: null,
            schedule: "* * * * *",
            active: true,
            over_cap: false,
            command: "select cleanup.run('canary-literal')",
          },
          {
            job_id: "2",
            job_name: "big",
            schedule: "0 * * * *",
            active: false,
            over_cap: true,
            command: null,
          },
        ],
      });
      const check = sent.find(
        (s) => s.sql === "relation-check" && (s.params?.[1] as string) === "job",
      );
      expect(check?.params).toEqual([
        "cron",
        "job",
        ["jobid", "jobname", "schedule", "command", "active"],
      ]);
      const read = sent.find((s) => s.sql === "cron-jobs");
      expect(read?.params).toEqual([1024 * 1024]);
      expect(snapshot.cron_jobs.map((j) => j.name)).toEqual(["big", "job 1"]);
      expect(snapshot.cron_jobs.find((j) => j.name === "job 1")?.command?.tokens).toEqual([
        { t: "keyword", v: "select" },
        { t: "identifier", v: "cleanup" },
        { t: "punctuation", v: "." },
        { t: "identifier", v: "run" },
        { t: "punctuation", v: "(" },
        { t: "redacted-string", v: "8-31" },
        { t: "punctuation", v: ")" },
      ]);
      expect(snapshot.cron_jobs.find((j) => j.name === "big")?.command).toBeNull();
      expect(JSON.stringify(snapshot)).not.toContain("canary-literal");
      expect(snapshot.coverage.find((c) => c.query === "cron-jobs")).toEqual({
        query: "cron-jobs",
        status: "limit-exceeded",
        rows: 2,
        detail: "1 over the size limit",
      });
    });
  });
});
