import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { lengthBucket, Redactor, type KeptStrings } from "../../src/collect/redact.ts";
import { LENGTH_BUCKETS, type Token } from "../../src/model/snapshot.ts";

const canaries = (
  JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as { canaries: { value: string }[] }
).canaries.map((canary) => canary.value);

const NONE: KeptStrings = { exact: [], prefix: [] };
const redactor = (kept = NONE) => new Redactor(kept);
const tokensOf = (text: string, kept = NONE): Token[] => {
  const result = redactor(kept).tokens(text);
  if (result === null) throw new Error("over the cap");
  return result;
};
const shape = (tokens: Token[]): string[] =>
  tokens.map((t) => `${t.t}:${t.v}${t.dynamic === true ? "!" : ""}`);

describe("redaction", () => {
  test("keeps keywords, identifiers, operators, punctuation and parameters", () => {
    expect(shape(tokensOf('SELECT Foo, "Bar""x" FROM s.t WHERE a >= $1::int'))).toEqual([
      "keyword:select",
      "identifier:foo",
      "punctuation:,",
      'identifier:"Bar""x"',
      "keyword:from",
      "identifier:s",
      "punctuation:.",
      "identifier:t",
      "keyword:where",
      "identifier:a",
      "operator:>=",
      "parameter:$1",
      "punctuation:::",
      "keyword:int",
    ]);
  });

  test("keeps numbers of at most six characters and buckets the rest", () => {
    const r = redactor();
    expect(shape(r.tokens("1 123456 1234567 1.5e100 $1234567") ?? [])).toEqual([
      "number:1",
      "number:123456",
      "redacted-number:1-7",
      "redacted-number:1-7",
      "redacted-number:8-31",
    ]);
    expect(r.counts.numbers).toBe(3);
  });

  test("replaces every string form with a length bucket and counts it", () => {
    const r = redactor();
    const forms = [
      "''",
      "'abc'",
      "E'a\\nb'",
      "U&'d\\0061'",
      "b'1010'",
      "x'1f'",
      "$$body$$",
      "$t$ a longer body of text here, 32+ ... $t$",
      "'" + "a".repeat(200) + "'",
    ];
    const tokens = r.tokens(forms.join(" , ")) ?? [];
    expect(tokens.filter((t) => t.t === "redacted-string").map((t) => t.v)).toEqual([
      "0",
      "1-7",
      "1-7",
      "8-31",
      "1-7",
      "1-7",
      "1-7",
      "32-127",
      "128+",
    ]);
    expect(r.counts.strings).toBe(forms.length);
  });

  test("buckets", () => {
    expect([0, 1, 7, 8, 31, 32, 127, 128, 5000].map(lengthBucket)).toEqual([
      "0",
      "1-7",
      "1-7",
      "8-31",
      "8-31",
      "32-127",
      "32-127",
      "128+",
      "128+",
    ]);
    expect(new Set([0, 1, 7, 8, 31, 32, 127, 128, 5000].map(lengthBucket))).toEqual(
      new Set(LENGTH_BUCKETS),
    );
  });

  test("drops comments and counts them", () => {
    const r = redactor();
    expect(shape(r.tokens("a -- secret\n/* more /* nested */ */ b") ?? [])).toEqual([
      "identifier:a",
      "identifier:b",
    ]);
    expect(r.counts.comments).toBe(2);
  });

  test("a string that names the platform in a plain return is redacted", () => {
    const tokens = tokensOf("begin return 'select auth.uid()'; end");
    expect(shape(tokens)).toEqual([
      "keyword:begin",
      "keyword:return",
      "redacted-string:8-31",
      "punctuation:;",
      "keyword:end",
    ]);
    expect(tokens.some((t) => t.v === "uid")).toBe(false);
  });

  test("the string after execute is re-lexed and its tokens marked dynamic", () => {
    const tokens = tokensOf("execute 'select auth.uid() where k = ''secret'''");
    expect(shape(tokens)).toEqual([
      "keyword:execute",
      "keyword:select!",
      "identifier:auth!",
      "punctuation:.!",
      "identifier:uid!",
      "punctuation:(!",
      "punctuation:)!",
      "keyword:where!",
      "identifier:k!",
      "operator:=!",
      "redacted-string:1-7!",
    ]);
  });

  test("the first argument of format and pg_catalog.format is dynamic SQL; later arguments are not", () => {
    for (const call of [
      "format('select a.b from %I', 'x')",
      "pg_catalog.format('select a.b from %I', 'x')",
    ]) {
      const out = shape(tokensOf(`execute ${call}`));
      expect(out).toContain("identifier:b!");
      expect(out.at(-2)).toBe("redacted-string:1-7");
    }
    expect(shape(tokensOf("select other.format('select a.b')"))).not.toContain("identifier:b!");
    expect(shape(tokensOf("select x.format('select a.b')"))).toContain("redacted-string:8-31");
  });

  test("format outside execute is an ordinary call: its literals are redacted", () => {
    const bearer = "Bearer CANARYBEARER %s";
    const url = "https://canaryhostlabel.example.test/functions/v1/%s";
    for (const text of [
      `select format('${bearer}', x)`,
      `select format('${url}', fn)`,
      `select pg_catalog.format('${url}', fn)`,
      `begin return format('${url}', fn); end`,
      `perform format('${bearer}', x)`,
    ]) {
      const stored = JSON.stringify(tokensOf(text)).toLowerCase();
      for (const leaked of ["canarybearer", "canaryhostlabel", "functions", "example", "bearer"]) {
        expect(stored, text).not.toContain(leaked);
      }
      expect(shape(tokensOf(text)).some((entry) => entry.endsWith("!"))).toBe(false);
    }
  });

  test("execute format keeps the identifiers of its first argument as dynamic tokens", () => {
    for (const call of ["format", "pg_catalog.format", "FORMAT"]) {
      const out = shape(tokensOf(`execute ${call}('select %I.uid()', s)`));
      expect(out).toContain("identifier:uid!");
    }
  });

  test("dynamic SQL inside dynamic SQL is re-lexed twice and no deeper", () => {
    const level3 = "execute 'execute ''execute ''''select zzz'''''''";
    const out = shape(tokensOf(level3));
    expect(out.join(" ")).not.toContain("zzz");
    expect(out).toContain("keyword:execute!");
    expect(out.at(-1)?.startsWith("redacted-string")).toBe(true);
    const level2 = shape(tokensOf("execute 'execute ''select yyy'''"));
    expect(level2).toContain("identifier:yyy!");
  });

  test("a string that is not dynamic SQL position stays redacted even if it holds SQL", () => {
    expect(shape(tokensOf("select 'execute 1'"))).toEqual([
      "keyword:select",
      "redacted-string:8-31",
    ]);
  });

  test("kept strings: exact, and the matched prefix only", () => {
    const kept = { exact: ["request.setting"], prefix: ["/api/v1", "/api"] };
    expect(shape(tokensOf("'request.setting' 'request.setting2'", kept))).toEqual([
      "kept-string:request.setting",
      "redacted-string:8-31",
    ]);
    const tokens = tokensOf("'/api/v1/items?key=SECRET' '/other' 'x'", kept);
    expect(shape(tokens)).toEqual([
      "kept-string:/api/v1",
      "redacted-string:1-7",
      "redacted-string:1-7",
    ]);
    expect(JSON.stringify(tokens)).not.toContain("SECRET");
    expect(shape(tokensOf("'abc'", { exact: [], prefix: [""] }))).toEqual(["redacted-string:1-7"]);
  });

  test("a kept string inside dynamic SQL stays kept", () => {
    const kept = { exact: ["request.setting"], prefix: [] };
    const tokens = tokensOf("execute 'select current_setting(''request.setting'')'", kept);
    expect(shape(tokens)).toContain("kept-string:request.setting!");
  });

  test("a body in a language other than sql and plpgsql is not stored and counts as one string", () => {
    const r = redactor();
    expect(r.routineBody("plv8", "const a = 'sb_secret'; return a;", null)).toBeNull();
    expect(r.routineBody("plpython3u", "x = 1", null)).toBeNull();
    expect(r.counts.strings).toBe(2);
    expect(r.routineBody("c", null, null)).toBeNull();
    expect(r.counts.strings).toBe(2);
    expect(r.routineBody("PLPGSQL", "begin return 1; end", null)?.tokens.length).toBeGreaterThan(0);
    expect(r.routineBody("sql", "", "begin atomic select 1; end")?.tokens[0]?.v).toBe("begin");
  });

  test("role-setting values become one redacted token unless kept", () => {
    const r = redactor({ exact: ["public"], prefix: [] });
    expect(r.setting("pgrst.key=nwc_secret_value")).toEqual({
      name: "pgrst.key",
      value: { tokens: [{ t: "redacted-string", v: "8-31" }] },
    });
    expect(r.setting("search_path=public").value.tokens).toEqual([
      { t: "kept-string", v: "public" },
    ]);
    expect(r.setting("flag").value.tokens).toEqual([{ t: "redacted-string", v: "0" }]);
    expect(r.counts.strings).toBe(2);
  });

  test("a listed setting keeps a schema list and no other setting's value", () => {
    const r = new Redactor(NONE, ["s.schemas"]);
    expect(r.setting("s.schemas=public, graphql_public,x$1").value.tokens).toEqual([
      { t: "kept-string", v: "public, graphql_public,x$1" },
    ]);
    expect(r.setting("other.schemas=public,graphql_public").value.tokens).toEqual([
      { t: "redacted-string", v: "8-31" },
    ]);
    for (const value of ["", "a=b", "pw://u:p@h", "a;b", "a\nb", "x".repeat(1025), `"quoted"`]) {
      expect(r.setting(`s.schemas=${value}`).value.tokens.map((t) => t.t)).toEqual([
        "redacted-string",
      ]);
    }
  });

  test("a routine keeps only its search_path, as schema names", () => {
    const r = redactor();
    expect(
      r.searchPath(["x=1", 'search_path="$user", Public, "My ""S""", \'extensions\'']),
    ).toEqual(["$user", "public", 'My "S"', "extensions"]);
    expect(r.searchPath(['search_path=""'])).toEqual([]);
    expect(r.searchPath(["statement_timeout=5s"])).toBeNull();
    expect(r.searchPath(null)).toBeNull();
    expect(r.searchPath(["search_path=" + "a, ".repeat(100)])).toHaveLength(64);
  });

  test("a definition over the size cap is refused and counted", () => {
    const r = redactor();
    expect(r.expression("a".repeat(1024 * 1024 + 1))).toBeNull();
    expect(r.exceeded).toBe(1);
    expect(r.expression(null)).toBeNull();
    expect(r.exceeded).toBe(1);
  });

  describe("no canary survives", () => {
    const carriers = (canary: string): Record<string, string> => ({
      string: `select '${canary}'`,
      "escape string": `select E'${canary.replaceAll("'", "\\'")}'`,
      comment: `select 1 -- ${canary}`,
      "block comment": `select /* ${canary} */ 1`,
      "dollar quote": `select $q$ ${canary} $q$`,
      "dynamic sql": `execute 'select ''${canary}'''`,
      "format sql": `execute format('select %L, ''${canary}''', 1)`,
      "nested dynamic sql": `execute 'execute ''select ''''${canary}'''''''`,
      "bit and unicode strings": `select U&'${canary}', b'0101'`,
    });
    const expectClean = (tokens: Token[], canary: string): void => {
      const stored = JSON.stringify(tokens);
      expect(stored).not.toContain(canary);
      expect(stored.toLowerCase()).not.toContain(canary.toLowerCase());
    };

    test.each(canaries.map((canary, index) => [index, canary] as const))(
      "canary %i in strings, comments, dollar quotes and dynamic SQL",
      (_index, canary) => {
        for (const [, text] of Object.entries(carriers(canary))) {
          expectClean(tokensOf(text), canary);
        }
      },
    );

    test.each(canaries.map((canary, index) => [index, canary] as const))(
      "canary %i in role-setting values, routine bodies and search paths",
      (_index, canary) => {
        const r = redactor();
        expectClean(r.setting(`pgrst.key=${canary}`).value.tokens, canary);
        expect(r.routineBody("plv8", `return '${canary}';`, null)).toBeNull();
        expect(
          JSON.stringify(r.routineBody("plpgsql", `begin return '${canary}'; end`, null)),
        ).not.toContain(canary);
        expect(r.searchPath([`statement_timeout=${canary}`])).toBeNull();
      },
    );
  });
});
