import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { loadModule, scanSync } from "libpg-query";
import { KEYWORDS } from "../../src/collect/keywords.ts";
import {
  foldIdentifier,
  lex,
  MAX_INPUT_BYTES,
  MAX_TOKENS,
  routineCalls,
  stringValue,
  type LexKind,
} from "../../src/collect/lexer.ts";
import { seededRandom } from "./random.ts";

await loadModule();

interface Shape {
  kind: LexKind;
  text: string;
}

function mine(input: string): Shape[] {
  return lex(input).tokens.map((t) => ({ kind: t.kind, text: input.slice(t.start, t.end) }));
}

const OPERATOR_CHARS = "~!@#^&|`?+-*/%<>=";

/** The server scanner's tokens in the lexer's vocabulary; null when the scanner rejects the input. */
function scanner(input: string): Shape[] | null {
  let result;
  try {
    result = scanSync(input);
  } catch {
    return null;
  }
  return result.tokens.map((t) => {
    let kind: LexKind;
    if (t.tokenType === 275 || t.tokenType === 276) kind = "comment";
    else if (t.tokenType >= 261 && t.tokenType <= 264) kind = "string";
    else if (t.tokenType === 260 || t.tokenType === 266) kind = "number";
    else if (t.tokenType === 267) kind = "parameter";
    else if (t.keywordKind !== 0) kind = "keyword";
    else if (t.tokenType === 258)
      kind = t.text.startsWith('"') ? "quoted-identifier" : "identifier";
    else if (t.tokenType === 259) kind = "quoted-identifier";
    else if (t.tokenType >= 268 && t.tokenType <= 270) kind = "punctuation";
    else if (t.tokenType >= 271 || t.tokenType === 265) kind = "operator";
    else
      kind = OPERATOR_CHARS.includes(String.fromCharCode(t.tokenType)) ? "operator" : "punctuation";
    return { kind, text: t.text };
  });
}

function expectAgreement(input: string): void {
  const expected = scanner(input);
  if (expected === null) return;
  expect(mine(input)).toEqual(expected);
}

const sqlFiles = (dir: string): string[] =>
  readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .map((file) => `${dir}${file}`);

describe("the lexer against the server scanner", () => {
  const corpus = [
    ...sqlFiles("fixture/supabase/migrations/"),
    ...sqlFiles("queries/"),
    "fixture/supabase/seed.sql",
  ];

  test("the corpus is not empty", () => {
    expect(corpus.length).toBeGreaterThan(10);
  });

  test.each(corpus)("agrees on %s", (file) => {
    const text = readFileSync(file, "utf8");
    expect(scanner(text)).not.toBeNull();
    expectAgreement(text);
  });

  const edgeCases = [
    "select 1 -- c\n, 'a''b', E'x\\n', $t$q$t$, U&'d', x'1f', 1.5e3, 0x1F, 1_000, a::b, $1, \"Q\"",
    "+-*/ <> >= !~~* @@ ; /* a /* b */ c */ b'101' U&\"x\" 1..2 $$z$$",
    "'a'\n'b'",
    "'a' 'b'",
    "'a' -- c\n'b'",
    "'a' /* x */ \n 'b'",
    "'a'  \n  -- c\n  \n 'b'",
    "E'a'\n'b\\'' ",
    "E'\\\\' 'x'",
    "b'1'\n'0'",
    "x'1''0'",
    "N'abc' n'x'",
    "é'a' été select x",
    "a.5 1_0.. 1.. 1.e3 1.5.3 .5 5. 1e5 1E+5 .5e-3 0b101 0o17 0XFF 0x_1f",
    "=> := :: .. <= != <> ||- +-+ *-- c\nx",
    "a/*b*/c",
    "\\ { } ~ $ foo$bar $a b",
    "$a$x$a$ $1$ $12 $a$ b $a$ $$ $$",
    "U&'a'\n'b' UESCAPE '!'",
    '"a""b" U&"a" u&"b"',
    "$$a$$b$$",
    "?  a ? b #> c - - / * + !",
    "a -> b ->> c #>> d @> e <@ f && g",
    "1 - -1 1--1\n1+-1 a+--b",
    "select/*c*/1",
    "x ;;; ()[],.;:",
    "'' '''' E'''' \"\"\"\"",
    "e'' b'' x'' $$$$",
    "/* /* */",
    "'\t'\r\n'x'",
    "'a'\r'b'",
    "$a$ $b$ x $b$ $a$",
    "$é$ x $é$ $_1$ x $_1$",
  ];

  test.each(edgeCases.map((text) => [JSON.stringify(text), text] as const))(
    "agrees on %s",
    (_name, text) => {
      expectAgreement(text);
    },
  );

  test("agrees on randomly assembled input", () => {
    const pieces = [
      "select",
      "from",
      "execute",
      "format",
      "foo",
      "Foo",
      '"Q"',
      "é",
      "'a'",
      "'it''s'",
      "E'\\''",
      "$$x$$",
      "$t$y$t$",
      "1",
      "1.5",
      ".5",
      "1e3",
      "0x1f",
      "1_0",
      "$1",
      "::",
      ":",
      ".",
      "..",
      ",",
      ";",
      "(",
      ")",
      "[",
      "]",
      "+",
      "-",
      "*",
      "/",
      "<",
      ">",
      "=",
      "<=",
      "=>",
      "~",
      "!",
      "@",
      "#",
      "||",
      "--c\n",
      "/*c*/",
      "/*",
      "*/",
      " ",
      "\n",
      "\t",
      "\\",
      "{",
      "}",
      '"',
      "'",
      "$",
      "&",
      "U&'x'",
      "b'1'",
      "x'f'",
      "N'x'",
      "?",
      "%",
      "^",
      "`",
    ];
    const random = seededRandom(20261202);
    let compared = 0;
    for (let round = 0; round < 6000; round++) {
      let text = "";
      for (let n = 1 + Math.floor(random() * 12); n > 0; n--) {
        text += pieces[Math.floor(random() * pieces.length)] ?? "";
        if (random() < 0.5) text += " ";
      }
      if (scanner(text) !== null) compared++;
      expectAgreement(text);
    }
    expect(compared).toBeGreaterThan(500);
  });
});

describe("the keyword list", () => {
  test("is exactly the scanner's keywords", () => {
    const wasm = readFileSync("node_modules/libpg-query/wasm/libpg-query.wasm");
    // The scanner embeds its keywords as one NUL-separated run, in alphabetical order.
    let at = wasm.indexOf("abort\0absent\0");
    const embedded: string[] = [];
    while (at >= 0) {
      const end = wasm.indexOf(0, at);
      const word = wasm.toString("latin1", at, end);
      if (!/^[a-z_]+$/.test(word)) break;
      embedded.push(word);
      at = end + 1;
    }
    expect([...KEYWORDS]).toEqual(embedded);
    for (const word of KEYWORDS) {
      expect(scanSync(word).tokens[0]?.keywordKind).not.toBe(0);
    }
  });
});

describe("the lexer on its own terms", () => {
  test("folds unquoted words and keeps the rest", () => {
    expect(foldIdentifier("SeLeCt_É")).toBe("select_É");
  });

  test("an unterminated string, comment or identifier runs to the end", () => {
    for (const text of ["'abc", "/* abc", '"abc', "$a$ abc", "E'abc\\", "-- abc", "U&'abc"]) {
      const tokens = mine(text);
      expect(tokens).toHaveLength(1);
      expect(tokens[0]?.text).toBe(text);
    }
  });

  test("decodes string values", () => {
    expect(stringValue("'it''s'")).toBe("it's");
    expect(stringValue("E'a\\nb\\x41\\101\\u0041\\\\'")).toBe("a\nbAAA\\");
    expect(stringValue("'a'\n'b'")).toBe("ab");
    expect(stringValue("$t$ x $t$")).toBe(" x ");
    expect(stringValue("$t$ x")).toBe(" x");
    expect(stringValue("x'1f'")).toBeNull();
    expect(stringValue("U&'a'")).toBeNull();
    expect(stringValue("E'\\")).toBe("");
  });

  test("caps the input bytes and the tokens", () => {
    expect(lex("a ".repeat(10), 5)).toMatchObject({ exceeded: true });
    expect(lex("a ".repeat(10), 5).tokens).toHaveLength(5);
    const big = "é".repeat(MAX_INPUT_BYTES / 2 + 1);
    expect(lex(big)).toEqual({ tokens: [], exceeded: true });
    expect(lex("a".repeat(MAX_INPUT_BYTES)).exceeded).toBe(false);
    expect(lex("x ".repeat(MAX_TOKENS + 10)).tokens.length).toBe(MAX_TOKENS);
  });
});

describe("operator runs", () => {
  test.each([
    ["plus signs", "+".repeat(1_000_000)],
    ["alternating plus and minus", "+-".repeat(500_000)],
    ["alternating minus and plus", "-+".repeat(500_000)],
  ])("a million characters of %s are lexed in linear time", (_name, input) => {
    const started = Date.now();
    const result = lex(input);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.exceeded).toBe(true);
    expect(result.tokens).toHaveLength(MAX_TOKENS);
  });

  test("a run of minus signs is one comment", () => {
    const result = lex("-".repeat(1_000_000));
    expect(result).toMatchObject({ exceeded: false });
    expect(result.tokens).toHaveLength(1);
  });

  test("an operator is read up to 63 characters, the longest the server accepts", () => {
    const text = "<".repeat(80);
    expect(mine(text).map((t) => t.text.length)).toEqual([63, 17]);
  });
});

describe("fuzzing", () => {
  test("random strings never throw and respect the caps", () => {
    const random = seededRandom(7);
    for (let round = 0; round < 3000; round++) {
      const length = Math.floor(random() * 300);
      let text = "";
      for (let n = 0; n < length; n++) {
        const roll = random();
        text += String.fromCharCode(
          roll < 0.7 ? 32 + Math.floor(random() * 95) : Math.floor(random() * 0x800),
        );
      }
      const result = lex(text, 50);
      expect(result.tokens.length).toBeLessThanOrEqual(50);
      let last = 0;
      for (const token of result.tokens) {
        expect(token.start).toBeGreaterThanOrEqual(last);
        expect(token.end).toBeGreaterThan(token.start);
        expect(token.end).toBeLessThanOrEqual(text.length);
        last = token.end;
      }
    }
  });

  test("random bytes, lone surrogates and pathological nesting stay linear and total", () => {
    const random = seededRandom(11);
    const bytes = Buffer.alloc(100_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(random() * 256);
    const inputs = [
      bytes.toString("utf8"),
      bytes.toString("latin1"),
      "\ud800 \udc00 𐀀 '\ud800",
      "/*".repeat(50_000),
      "$a$".repeat(30_000),
      "'".repeat(50_000),
      "E'\\".repeat(30_000),
      "-".repeat(100_000),
      "0x_".repeat(30_000),
      "1_".repeat(30_000),
      '"'.repeat(40_001),
      "+".repeat(1_000_000),
      "-".repeat(1_000_000),
      "+-".repeat(500_000),
      "-+".repeat(500_000),
      "*/".repeat(500_000),
      "<=+".repeat(300_000),
    ];
    for (const input of inputs) {
      const started = Date.now();
      const result = lex(input);
      expect(result.tokens.length).toBeLessThanOrEqual(MAX_TOKENS);
      expect(Date.now() - started).toBeLessThan(5000);
    }
  });
});

describe("routineCalls", () => {
  test("keeps routine names only, also inside a dollar-quoted body", () => {
    const command =
      "select a.f('canary-literal'); do $$ begin perform b.g(1, 'secret-value'); end $$";
    const calls = routineCalls(command);
    expect(calls).toEqual(["a.f", "b.g"]);
    expect(JSON.stringify(calls)).not.toMatch(/canary|secret/);
  });

  test("skips three-part names, over-long names and plain words", () => {
    expect(routineCalls("select x.y.z(1)")).toEqual([]);
    expect(routineCalls(`select s.${"n".repeat(64)}(1)`)).toEqual([]);
    expect(routineCalls("select now(), 1")).toEqual([]);
  });

  test("folds unquoted names and unquotes quoted ones", () => {
    expect(routineCalls('select PUBLIC.Run(), "My S"."F""x"()')).toEqual([
      "public.run",
      'My S.F"x',
    ]);
  });
});
