import { describe, expect, test } from "vitest";
import { InputFormatError } from "../../src/model/errors.ts";
import { builtInType, quoteIdentifier, sameSignature } from "../../src/shims/sql.ts";

describe("quoted identifiers", () => {
  test.each([
    ["plain", '"plain"'],
    ['a"b', '"a""b"'],
    ['"', '""""'],
    ["x@id@", '"x@id@"'],
    ["two\nlines", '"two\nlines"'],
    ["a--b", '"a--b"'],
    ["$nightwell$", '"$nightwell$"'],
    [":'x'", `":'x'"`],
  ])("%j is quoted as it stands", (name, written) => {
    expect(quoteIdentifier(name, "s")).toBe(written);
  });

  test.each(["", "a\u0000b"])("%j is refused", (name) => {
    expect(() => quoteIdentifier(name, "s")).toThrow(InputFormatError);
    expect(() => quoteIdentifier(name, "s")).toThrow('Shim "s": a name is empty');
  });
});

describe("two signatures", () => {
  test.each([
    ["an OUT argument is no part of one", "f(a integer, OUT b text)", "f(integer)", true],
    ["only OUT arguments", "f(OUT a text, OUT b oid)", "f()", true],
    ["an INOUT argument is", "f(INOUT a integer)", "f(integer)", true],
    ["a VARIADIC one is", "f(VARIADIC a text[])", "f(text[])", true],
    ["an unnamed VARIADIC one", "f(VARIADIC text[])", "f(text[])", true],
    ["a quoted name with a comma", 'f("a,b" integer, c text)', "f(integer,pg_catalog.text)", true],
    ["a quoted type with a comma", 'f(a public."x,y")', 'f(public."x,y")', true],
    ["a modifier with a comma", "f(a numeric(10,2))", "f(numeric(10,2))", true],
    ["unnamed", "f(uuid, boolean)", "f(uuid,pg_catalog.bool)", true],
    ["unnamed, of several words", "f(double precision)", "f(pg_catalog.float8)", true],
    ["a type the list lacks", "f(a cstring)", "f(pg_catalog.cstring)", true],
    ["another type", "f(a text)", "f(integer)", false],
    ["another count", "f(a integer, b integer)", "f(integer)", false],
    ["another name", "f(integer)", "g(integer)", false],
    ["no closing parenthesis", "x(a", "x(b", false],
    ["the same name without a signature", "x(a", "x(a", true],
    ["a relation", "table public.t", "table public.t", true],
    ["another relation", "table public.t", "table public.u", false],
    ["an unnamed OUT argument", "f(a integer, OUT public.t)", "f(integer)", true],
    ["an INOUT argument is not left out", "f(INOUT a integer)", "f()", false],
    ["a quoted name with spaces and quotes", 'f("my ""own"", arg" text)', "f(text)", true],
    [
      "a quoted type with a space",
      'f(a hr."My Type", hr."My Type")',
      'f(hr."My Type",hr."My Type")',
      true,
    ],
    ["a quoted type is not its last word", 'f(a hr."My Type")', 'f(Type")', false],
    ["of several words, named", "f(a timestamp with time zone)", "f(pg_catalog.timestamptz)", true],
    ["of several words, an array", "f(a character varying[])", "f(character varying[])", true],
    ["of several words, unnamed array", "f(bit varying[])", "f(pg_catalog.varbit[])", true],
    ["a pg_catalog array", "f(a double precision[])", "f(pg_catalog.float8[])", true],
    ["an array is not its element", "f(a text[])", "f(text)", false],
    ["a name is not part of a type", "f(a double precision)", "f(precision)", false],
    ["a name that starts a type", "f(double integer)", "f(integer)", true],
    ["a key is no other text", "f()", '["f"]', false],
  ])("%s", (_case, listed, types, same) => {
    expect(sameSignature(listed, types)).toBe(same);
  });

  test.each([
    'f(a "b)',
    'f(")',
    "f(()",
    "f())",
    "f(,)",
    "f([])",
    'f(a "x", "y)',
    "f(OUT ()",
    "(",
    ")",
  ])("the unbalanced %s is read without a failure", (signature) => {
    expect(sameSignature(signature, signature)).toBe(true);
  });
});

describe("the built-in type list", () => {
  test.each([
    ["uuid", "pg_catalog.uuid"],
    ["integer", "pg_catalog.int4"],
    ["double precision", "pg_catalog.float8"],
    ["character varying", "pg_catalog.varchar"],
    ["character varying(255)", "pg_catalog.varchar"],
    ["character(3)", "pg_catalog.bpchar"],
    ["bit varying(5)", "pg_catalog.varbit"],
    ["numeric(10,2)", "pg_catalog.numeric"],
    ["numeric(3,-2)", "pg_catalog.numeric"],
    ["time(0) without time zone", "pg_catalog.time"],
    ["timestamp(3) with time zone", "pg_catalog.timestamptz"],
    ["text[]", "pg_catalog.text[]"],
    ["character varying(10)[]", "pg_catalog.varchar[]"],
    ["timestamp(6) without time zone[]", "pg_catalog.timestamp[]"],
  ])("%s is written as %s", (printed, written) => {
    expect(builtInType(printed)).toBe(written);
  });

  test.each([
    "",
    "Text",
    "public.text",
    "email_address",
    "email_address[]",
    "text[][]",
    "text []",
    "interval day to second",
    "text; drop table x",
    "text(1) primary key",
    "constructor",
    "toString",
  ])("%j is not listed", (printed) => {
    expect(builtInType(printed)).toBeNull();
  });
});
