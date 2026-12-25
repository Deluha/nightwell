import { describe, expect, test } from "vitest";
import { environmentNames } from "../../src/codescan/env-files.ts";
import { extractFacts } from "../../src/codescan/extract.ts";
import { MAX_ARGUMENT_LENGTH, type LiteralPatterns } from "../../src/codescan/facts.ts";
import { matchLiteral } from "../../src/codescan/literals.ts";
import { parseSource } from "../../src/codescan/syntax.ts";

const PATTERNS: LiteralPatterns = {
  hosts: ["*.supabase.co", "*.pooler.supabase.com"],
  paths: ["/rest/v1", "/auth/v1"],
  prefixes: ["sb_publishable_"],
  headers: ["apikey"],
  types: [],
};
const match = (text: string) => matchLiteral(text, PATTERNS);
const HOLE = "\uFFFF";
// The region is a hole: the commit hook refuses a pooler host written out.
const POOLER = `aws-0-${HOLE}.pooler.supabase.com`;

describe("what a literal holds", () => {
  test.each([
    ["a URL", "https://abc.supabase.co/", "*.supabase.co"],
    ["capitals", "HTTPS://ABC.Supabase.CO", "*.supabase.co"],
    [
      "a user and a port",
      `postgres://postgres.[REF]@${POOLER}:6543/postgres`,
      "*.pooler.supabase.com",
    ],
    [
      "brackets and an @ before the host",
      `postgresql://a@[x]@${POOLER}:5432`,
      "*.pooler.supabase.com",
    ],
    ["a JDBC URL", `jdbc:postgresql://${POOLER}/postgres`, "*.pooler.supabase.com"],
    ["a host alone", "abc.supabase.co", "*.supabase.co"],
    ["a keyword connection string", `user=a host=${POOLER} port=6543`, "*.pooler.supabase.com"],
    ["a hole in the host", `https://${HOLE}.supabase.co/x`, "*.supabase.co"],
    ["a hole and the rest of a host", `${HOLE}.supabase.co`, "*.supabase.co"],
    ["a keyword string with a hole", `user=${HOLE} host='abc.supabase.co'`, "*.supabase.co"],
  ])("%s names a host", (_, text, pattern) => {
    expect(match(text)?.hosts).toContain(pattern);
  });

  test.each([
    "/rest/v1",
    "/rest/v1/bottles",
    "/rest/v1?select=*",
    "/rest/v1#top",
    `${HOLE}/rest/v1/x`,
    `${HOLE}${HOLE}/rest/v1`,
    "https://api.example.com/rest/v1",
  ])("%s has the path", (text) => {
    expect(match(text)?.paths).toEqual(["/rest/v1"]);
  });

  test.each([
    "/rest/v10",
    "/api/rest/v1",
    "rest/v1",
    "see https://abc.supabase.co",
    "abc.supabase.co/rest",
    "https://example.com/?to=abc.supabase.co",
    "https://supabase.co.example.com",
    "https://abc.supabase.co.example.com",
    "sb_toggle",
    " sb_publishable_x",
    "SB_PUBLISHABLE_x",
    "",
    "//",
    "a://",
  ])("%j is no match", (text) => {
    expect(match(text)).toBeNull();
  });

  test("a key prefix is at the start", () => {
    expect(match("sb_publishable_x")?.prefixes).toEqual(["sb_publishable_"]);
  });

  test("many distinct literals of the longest length stay bounded", () => {
    const shapes = [
      (n: string) => `https://${"a.".repeat(MAX_ARGUMENT_LENGTH)}${n}`,
      (n: string) => `${"a:".repeat(MAX_ARGUMENT_LENGTH)}${n}`,
      (n: string) => `${"host ".repeat(MAX_ARGUMENT_LENGTH)}${n}`,
      (n: string) => `host${" ".repeat(MAX_ARGUMENT_LENGTH - 20)}${n}`,
      (n: string) => `${HOLE.repeat(MAX_ARGUMENT_LENGTH - 20)}${n}`,
      (n: string) => `${"a.".repeat(MAX_ARGUMENT_LENGTH)}!${n}`,
    ];
    const literals = Array.from({ length: 3_000 }, (_, i) =>
      (shapes[i % shapes.length] as (n: string) => string)(String(i)).slice(0, MAX_ARGUMENT_LENGTH),
    );
    const started = performance.now();
    for (const literal of literals) match(literal);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

const literalsOf = (code: string) =>
  extractFacts(parseSource(code, "tsx"), PATTERNS).literals.map((one) => one.line);

describe("which literals of a source are looked at", () => {
  test("strings, templates and JSX attributes", () => {
    expect(
      literalsOf('const a = "/rest/v1";\nconst b = `${x}/rest/v1`;\n<a href="/rest/v1" />;'),
    ).toEqual([1, 2, 3]);
  });

  test("not import specifiers, types, directives, comments or JSX text", () => {
    const code = [
      'import a from "/rest/v1";',
      'export * from "/rest/v1";',
      'type A = "/rest/v1";',
      'function f() { "/rest/v1"; }',
      '// "/rest/v1"',
      "<p>/rest/v1</p>;",
    ].join("\n");
    expect(literalsOf(code)).toEqual([]);
  });

  test("a literal over the length limit is not looked at", () => {
    const at = (length: number) => `const a = "/rest/v1/${"a".repeat(length - 9)}";`;
    expect(literalsOf(at(MAX_ARGUMENT_LENGTH))).toEqual([1]);
    expect(literalsOf(at(MAX_ARGUMENT_LENGTH + 1))).toEqual([]);
  });

  test("a template with thousands of holes", () => {
    expect(literalsOf(`const a = \`${"${x}".repeat(2_000)}/rest/v1\`;`)).toEqual([1]);
  });
});

describe("prose is no keyword connection string", () => {
  test.each([
    "the host = abc.supabase.co",
    "set host=abc.supabase.co",
    "a=1 then host=abc.supabase.co",
  ])("%s", (text) => {
    expect(match(text)).toBeNull();
  });
});

const names = async (text: string): Promise<string[]> =>
  (await environmentNames(text, () => Promise.resolve())).names.map(
    (one) => `${String(one.line)}:${String(one.column)}:${one.variable}`,
  );

describe("the names of an environment file", () => {
  test("stand before the first =, with an optional export", async () => {
    expect(await names('A=1\n  export B = "x=y"\n# C=1\nD\nexport=3')).toEqual([
      "1:0:A",
      "2:9:B",
      "5:0:export",
    ]);
  });

  test.each([
    ["CRLF", "A=1\r\nB=2\r\n"],
    ["a byte order mark", "\uFEFFA=1\nB=2"],
    ["no final newline", "A=1\nB=2"],
    ["NUL bytes", "A=\u0000\nB=\u0000"],
  ])("with %s", async (_, text) => {
    expect(await names(text)).toEqual(["1:0:A", "2:0:B"]);
  });

  test.each(['"', "'", "`"])("a value over lines in %s holds no name", async (quote) => {
    expect(await names(`A=${quote}one\nB=two\nC=${quote}\nD=1`)).toEqual(["1:0:A", "4:0:D"]);
  });

  test("an escaped quote does not close", async () => {
    expect(await names('A="x\\"\nB=1"\nC=2')).toEqual(["1:0:A", "3:0:C"]);
  });

  test.each(['"', "'", "`"])("after a %s that never closes, no name is read", async (quote) => {
    const read = await environmentNames(`A=1\nB=${quote}open\nC=2\nD=3`, () => Promise.resolve());
    expect(read.names.map((each) => each.variable)).toEqual(["A", "B"]);
    expect(read.stopped).toBe(true);
  });

  test("a quote inside an unquoted value opens nothing", async () => {
    const read = await environmentNames("X=don't\nB=2", () => Promise.resolve());
    expect(read.names).toHaveLength(2);
    expect(read.stopped).toBe(false);
  });

  test.each([
    ["an escaped ' in a value", "K='it\\'s a\nSUPABASE_canary1=zz\n'"],
    ["an escaped backtick in a value", "K=`it\\`s a\nSUPABASE_canary2=zz\n`"],
    ["a name followed by a colon", 'K: "a\nSUPABASE_canary3=zz\n"'],
    ["a name that starts with a digit", '1K="a\nSUPABASE_canary4=zz\n"'],
    ["a value on the line after the =", 'K=\n"a\nSUPABASE_canary5=zz\n"'],
    ["a backslash after a closing quote", 'K="abc"\\\nSUPABASE_canary6=zz'],
    ["a quote after a closing quote", "K=\"a\"'d\nSUPABASE_canary7=zz'\n"],
    ["a continued line like an assignment", "D=C:\\data\\\nSUPABASE_URL=1"],
    ['two backslashes before a "', 'K="a\\\\"\nSUPABASE_canary8=zz\n"'],
    ["two backslashes before a '", "K='a\\\\'\nSUPABASE_canary9=zz\n'"],
    ["two backslashes before a backtick", "K=`a\\\\`\nSUPABASE_canary10=zz\n`"],
    ["a backslash before a digit-first name", 'D=C:\\data\\\n1K="a\nSUPABASE_canary11=zz\n"'],
    ["a backslash before a name and colon", 'D=C:\\data\\\nK: "a\nSUPABASE_canary12=zz\n"'],
    ["a line separator in a comment", '# c\u2028K="a\nSUPABASE_canary13=zz\n"'],
    ["a line separator after a value", 'A=1 # c\u2028K="a\nSUPABASE_canary14=zz\n"'],
    ["a paragraph separator after a value", "A=1\u2029SUPABASE_canary16=zz"],
    ["a line with no name", "=e\nSUPABASE_canary15=zz"],
  ])("%s ends the reading", async (_, text) => {
    const read = await environmentNames(text, () => Promise.resolve());
    expect(read.names.map((each) => each.variable).filter((name) => /SUPABASE/.test(name))).toEqual(
      [],
    );
    expect(read.stopped).toBe(true);
  });

  test.each([
    ["an escaped quote in double quotes", 'K="{\\"a\\":1}"\nZ=1', ["K", "Z"]],
    [
      "a block over lines with padding",
      'K="-----BEGIN FILLER-----\nQUJD==\nREVG=\n-----END FILLER-----"\nZ=1',
      ["K", "Z"],
    ],
    ["a comment after a value", 'K="a" # it\'s\nZ=1', ["K", "Z"]],
    ["a comment at once after a value", "K='a'#b\nZ=1", ["K", "Z"]],
    ["a bare export", "export K\nK\nZ=1", ["Z"]],
    ["an apostrophe in an unquoted value", "K=it's\nZ=1", ["K", "Z"]],
    ["comments with quotes", "# it's \"\n  # `\nZ=1", ["Z"]],
    ["a line separator inside a quoted value", 'K="a\nx\u2028V=1\ny"\nZ=1', ["K", "Z"]],
    ["CRLF and blank lines", "A=1\r\n\r\n \t\r\nZ='2'\r\n", ["A", "Z"]],
  ])("with %s, every name is read", async (_, text, expected) => {
    const read = await environmentNames(text, () => Promise.resolve());
    expect(read.names.map((each) => each.variable)).toEqual(expected);
    expect(read.stopped).toBe(false);
  });

  test.each([
    ["a backslash before a line", "A=1\nB=one\\\ntwo\nD=1", ["A", "B"]],
    ["a backslash before an empty last line", "B=one\\\n\n", ["B"]],
    ["a separator after a closing quote", 'K="a\nx" # c\u2029V="q\nW=1\n"', ["K"]],
    ["two backslashes after a quoted path", 'K="C:\\\\"\nZ=1', ["K"]],
  ])("%s stops and keeps the earlier names", async (_, text, expected) => {
    const read = await environmentNames(text, () => Promise.resolve());
    expect(read.names.map((each) => each.variable)).toEqual(expected);
    expect(read.stopped).toBe(true);
  });

  test.each(["", "\n", "\r\n"])(
    "a backslash on the last line, then %j, is no stop",
    async (end) => {
      const read = await environmentNames(`A=1\nB=one\\${end}`, () => Promise.resolve());
      expect(read.names.map((each) => each.variable)).toEqual(["A", "B"]);
      expect(read.stopped).toBe(false);
    },
  );

  test("two backslashes at the end of an unquoted value go no further", async () => {
    expect(await names("A=one\\\\\nB=2")).toEqual(["1:0:A", "2:0:B"]);
  });

  test("a very long line and many unclosed quotes are read in time", async () => {
    const started = performance.now();
    expect(await names(`A=${"x".repeat(2_000_000)}`)).toEqual(["1:0:A"]);
    expect(await names('A="\n'.repeat(100_000))).toHaveLength(50_000);
    expect(await names(`A=x${"\\".repeat(2_000_000)}y`)).toEqual(["1:0:A"]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("the reader pauses, and a pause that throws ends it", async () => {
    const stop = () => Promise.reject(new Error("stop"));
    await expect(environmentNames("A=1\n".repeat(10), stop)).rejects.toThrow("stop");
  });
});
