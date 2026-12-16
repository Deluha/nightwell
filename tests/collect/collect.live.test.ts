// Live: needs the started fixture database and NIGHTWELL_LIVE=1. The connection string comes from
// NIGHTWELL_FIXTURE_DATABASE_URL and defaults to the local fixture.
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { FIXTURE_DATABASE_URL } from "./fixture-url.ts";
import { collectSnapshot } from "../../src/collect/collect.ts";
import { openSession } from "../../src/collect/connection.ts";
import { loadQueries } from "../../src/collect/queries.ts";
import { compareSnapshots } from "../../src/collect/snapshot.ts";
import * as statements from "../../src/collect/statements.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import {
  ConnectionError,
  DeadlineError,
  RuntimeError,
  StatementFailure,
} from "../../src/model/errors.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";

const URL_TEXT = FIXTURE_DATABASE_URL;
const canaries = (
  JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as { canaries: { value: string }[] }
).canaries.map((canary) => canary.value);

const options = {
  connectionString: URL_TEXT,
  keptStrings: { exact: [], prefix: [] },
  roleNames: ["anon", "authenticated"],
  keptSettingValues: [],
  toolVersion: "0.0.0-test",
};

describe.skipIf(process.env["NIGHTWELL_LIVE"] !== "1")("collecting the fixture", () => {
  test("a snapshot that is valid, complete, free of canaries and repeatable", async () => {
    const first = await collectSnapshot(options);
    const second = await collectSnapshot(options);

    const schema = JSON.parse(readFileSync("schema/snapshot.schema.json", "utf8")) as object;
    const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
    expect(validate(JSON.parse(canonicalJson(first))), JSON.stringify(validate.errors)).toBe(true);

    expect(first.coverage.filter((entry) => entry.status !== "complete")).toEqual([]);
    expect(first.coverage.map((entry) => entry.query)).toEqual(
      loadQueries()
        .map((query) => query.name)
        .filter((name) => name !== "relation-check"),
    );
    expect(compareSnapshots(first, second)).toBe(true);

    const text = canonicalJson(first);
    for (const value of canaries) {
      const forms = [
        value,
        Buffer.from(value).toString("base64"),
        Buffer.from(value).toString("base64url"),
        encodeURIComponent(value),
        value.toLowerCase(),
      ];
      for (const form of forms) expect(text, form).not.toContain(form);
    }

    const partitioned = first.relations.filter((relation) => relation.name === "tasting_notes");
    expect(partitioned).toHaveLength(1);
    expect(partitioned[0]).toMatchObject({ kind: "partitioned-table", partitions: 2 });
    expect(first.relations.some((relation) => relation.name.startsWith("tasting_notes_20"))).toBe(
      false,
    );
    const anon = first.privileges.filter((p) => p.role === "anon");
    const authenticated = first.privileges.filter((p) => p.role === "authenticated");
    expect(anon.length).toBeGreaterThan(0);
    expect(authenticated.some((p) => p.on === "relation" && p.granted.includes("SELECT"))).toBe(
      true,
    );
    expect(authenticated.some((p) => p.on === "function" && p.granted.includes("EXECUTE"))).toBe(
      true,
    );
    expect(first.privileges.every((p) => p.granted.length > 0)).toBe(true);
    const dbSetting = first.database_settings.find((s) => s.database !== null);
    expect(dbSetting?.value.tokens).toHaveLength(1);
    expect(dbSetting?.value.tokens[0]?.t).toBe("redacted-string");
    expect(first.dependencies.some((d) => d.to.kind === "type")).toBe(true);
    expect(first.redaction.strings).toBeGreaterThan(0);
    expect(first.redaction.comments).toBeGreaterThan(0);
    expect(first.header.server_version_num).toBeGreaterThanOrEqual(150000);
    expect(JSON.stringify(first)).not.toContain("page_key");
    console.log(JSON.stringify({ coverage: first.coverage, redaction: first.redaction }));
  }, 60_000);

  test("an extension-owned schema and routine carry their extension", async () => {
    const snapshot: CatalogSnapshot = await collectSnapshot(options);
    expect(snapshot.schemas.some((schema) => schema.extension !== null)).toBe(true);
    expect(snapshot.routines.some((routine) => routine.extension !== null)).toBe(true);
  }, 60_000);

  test("a session refuses text outside the fixed set, closes twice without error", async () => {
    const session = await openSession(URL_TEXT);
    try {
      await expect(session.run("select 1")).rejects.toBeInstanceOf(RuntimeError);
      await session.run(statements.BEGIN);
      await session.run(statements.SET_SEARCH_PATH);
      const server = loadQueries().find((query) => query.name === "server");
      if (server === undefined) throw new Error("no server query");
      const [row] = await session.run(server);
      expect(Number(row?.["server_version_num"])).toBeGreaterThan(0);
      await session.run(statements.ROLLBACK);
    } finally {
      await session.close();
    }
    await session.close();
  });

  test("a bounded read returns no more than its row limit and leaves the session usable", async () => {
    const queries = loadQueries();
    const find = (name: string) => queries.find((query) => query.name === name);
    const schemas = find("schemas");
    const server = find("server");
    if (schemas === undefined || server === undefined) throw new Error("no such query");
    const session = await openSession(URL_TEXT);
    try {
      for (const statement of statements.PREAMBLE) await session.run(statement);
      const all = await session.run(schemas, ["0", statements.PAGE_SIZE]);
      expect(all.length).toBeGreaterThan(2);
      await session.run(statements.SAVEPOINT);
      const bounded = await session.run(schemas, ["0", statements.PAGE_SIZE], 2);
      await session.run(statements.RELEASE_SAVEPOINT);
      expect(bounded).toEqual(all.slice(0, 2));
      const exact = await session.run(schemas, ["0", statements.PAGE_SIZE], all.length);
      expect(exact).toEqual(all);
      await session.run(statements.SAVEPOINT);
      await expect(session.run(schemas, ["x", statements.PAGE_SIZE], 2)).rejects.toBeInstanceOf(
        StatementFailure,
      );
      await session.run(statements.ROLLBACK_TO_SAVEPOINT);
      const [row] = await session.run(server);
      expect(Number(row?.["server_version_num"])).toBeGreaterThan(0);
      await session.run(statements.ROLLBACK);
    } finally {
      await session.close();
    }
  });

  test("an aborted signal and a spent deadline close the connection", async () => {
    const controller = new AbortController();
    const attempt = openSession(URL_TEXT, { signal: controller.signal });
    controller.abort();
    await expect(attempt).rejects.toBeInstanceOf(RuntimeError);
    await expect(openSession(URL_TEXT, { deadlineMs: 0 })).rejects.toBeInstanceOf(DeadlineError);
    await expect(collectSnapshot({ ...options, deadlineMs: 0 })).rejects.toBeInstanceOf(
      DeadlineError,
    );
  });

  test("failures read as fixed wording, never the server's text or the string", async () => {
    const bad = [
      URL_TEXT.replace(/\/[^/]*$/, "/nightwell_no_such_database"),
      URL_TEXT.replace("postgres:postgres@", "nightwell_no_such_user:nightwellwrongpassword@"),
      URL_TEXT.replace(/:\d+\//, ":1/"),
    ];
    for (const text of bad) {
      const error: unknown = await openSession(text).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConnectionError);
      const message = (error as Error).message;
      for (const secret of [
        "nightwell_no_such",
        "nightwellwrongpassword",
        "127.0.0.1",
        "postgres",
      ]) {
        expect(message).not.toContain(secret);
      }
    }
  });
});
