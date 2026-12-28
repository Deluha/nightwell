import { describe, expect, test } from "vitest";
import { InputFormatError } from "../../src/model/errors.ts";
import { builtInType, quoteIdentifier } from "../../src/shims/sql.ts";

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
