import { describe, expect, test } from "vitest";
import { canonicalBytes, canonicalJson } from "../../src/model/canonical.ts";

describe("canonical form", () => {
  const values: unknown[] = [
    {},
    [],
    { a: 1, b: [true, null, "x"] },
    { text: "héllo wörld, 日本語, 😀" },
    { control: "a\u0001b\u007fc\u0085d\te" },
    { separators: "a\u2028b\u2029c" },
    { nested: { z: { y: 1, x: 2 }, a: [{ b: 1, a: 2 }] } },
  ];

  test.each(values.map((value, index) => [index, value] as const))(
    "canonicalBytes matches the UTF-8 length of canonicalJson (value %i)",
    (_index, value) => {
      expect(canonicalBytes(value)).toBe(Buffer.byteLength(canonicalJson(value), "utf8"));
    },
  );

  test("escapes the characters a terminal acts on", () => {
    expect(canonicalJson({ s: "a\u2028b\u0085c" })).toBe('{\n  "s": "a\\u2028b\\u0085c"\n}\n');
  });

  test("keys are sorted by code unit at every depth", () => {
    expect(canonicalJson({ b: 1, B: { y: 1, x: 2 }, a: 3, "\u00e9": 4, z: 5 })).toBe(
      '{\n  "B": {\n    "x": 2,\n    "y": 1\n  },\n  "a": 3,\n  "b": 1,\n  "z": 5,\n  "\u00e9": 4\n}\n',
    );
  });

  test("undefined properties are dropped", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{\n  "b": 1\n}\n');
  });

  test("an own __proto__ key is kept", () => {
    const value = JSON.parse('{"b":1,"__proto__":{"x":1},"a":2}') as unknown;
    expect(canonicalJson(value)).toBe(
      '{\n  "__proto__": {\n    "x": 1\n  },\n  "a": 2,\n  "b": 1\n}\n',
    );
    expect(canonicalBytes(value)).toBe(Buffer.byteLength(canonicalJson(value), "utf8"));
  });
});
