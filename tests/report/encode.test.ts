import { describe, expect, test } from "vitest";
import { canonicalJson } from "../../src/model/canonical.ts";
import { encodeForTerminal, encodeWithin, encodeWithinMiddle } from "../../src/report/encode.ts";
import { hasActive, isActiveCodePoint } from "./active.ts";

describe("encodeForTerminal", () => {
  test("writes controls, bidirectional controls and separators as visible escapes", () => {
    expect(encodeForTerminal("a\u001b[31m\u0007\r\n\u007f\u0085")).toBe(
      "a\\x1b[31m\\x07\\x0d\\x0a\\x7f\\x85",
    );
    expect(encodeForTerminal("\u202a\u202e\u2066\u2069\u200d\u200b\u2028\u2029\ufeff")).toBe(
      "\\u202a\\u202e\\u2066\\u2069\\u200d\\u200b\\u2028\\u2029\\ufeff",
    );
  });

  test("escapes the backslash, so an escape written by hand is not mistaken for an encoded one", () => {
    expect(encodeForTerminal("\\x1b")).toBe("\\\\x1b");
    expect(encodeForTerminal("\u001b")).not.toBe(encodeForTerminal("\\x1b"));
  });

  test("writes a code point beyond the basic plane as one visible escape, a lone surrogate as its unit", () => {
    expect(encodeForTerminal("a\u{E0041}\u{E0042}b")).toBe("a\\u{e0041}\\u{e0042}b");
    expect(encodeForTerminal("x\ud800y")).toBe("x\\ud800y");
    expect(encodeForTerminal("\udc00")).toBe("\\udc00");
    expect(encodeForTerminal("\u{1f600}")).toBe("\u{1f600}");
  });

  test("every code point from U+0000 to U+10FFFF: active ones become a visible escape, others stay", () => {
    const wrong: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      const character = String.fromCodePoint(code);
      const encoded = encodeForTerminal(character);
      const hex = code.toString(16);
      const escape =
        code === 0x5c
          ? "\\\\"
          : code < 0x100
            ? `\\x${hex.padStart(2, "0")}`
            : code <= 0xffff
              ? `\\u${hex.padStart(4, "0")}`
              : `\\u{${hex}}`;
      const expected = isActiveCodePoint(character) || code === 0x5c ? escape : character;
      if (encoded !== expected || hasActive(encoded)) wrong.push(hex);
    }
    expect(wrong).toEqual([]);
  });

  test("the JSON form holds no active character but its own line feeds, and parses back", () => {
    const wrong: string[] = [];
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code > 0xffff && !isActiveCodePoint(String.fromCodePoint(code)) && code % 97 !== 0)
        continue;
      const value = `a${String.fromCodePoint(code)}b`;
      const json = canonicalJson({ value });
      const parsed = JSON.parse(json) as { value: string };
      if (hasActive(json, { lineFeedAllowed: true }) || parsed.value !== value) {
        wrong.push(code.toString(16));
      }
    }
    expect(wrong).toEqual([]);
  });

  test("leaves ordinary text, including non-ASCII letters and markup, alone", () => {
    const text = "ünï <b>x</b> 'a'::text ## [y] 'q' \"d\"";
    expect(encodeForTerminal(text)).toBe(text);
  });
});

describe("encodeWithin", () => {
  test("cuts at a character boundary of the output and marks the cut", () => {
    expect(encodeWithin("abcdef", 4)).toBe("abc…");
    expect(encodeWithin("abc", 3)).toBe("abc");
    const cut = encodeWithin("\u001b\u001b\u001b", 6);
    expect(cut.length).toBeLessThanOrEqual(6);
    expect(cut).toBe("\\x1b…");
    expect(encodeWithin("abc", 0)).toBe("…");
  });
});

describe("encodeWithinMiddle", () => {
  test("keeps the start and the end, and the whole tail where it fits", () => {
    expect(encodeWithinMiddle("abc", 3)).toBe("abc");
    expect(encodeWithinMiddle("abcdefgh", 5)).toBe("ab…gh");
    expect(encodeWithinMiddle(`${"a".repeat(40)}:12:34`, 20, ":12:34")).toBe(
      "aaaaaaaaaa…aaa:12:34",
    );
    expect(encodeWithinMiddle(`${"a".repeat(20)}0123456789abcdef`, 26, "0123456789abcdef")).toBe(
      "aaaaaaaaa…0123456789abcdef",
    );
    expect(encodeWithinMiddle("abc", 0)).toBe("…");
  });

  test("never splits an escape or a surrogate pair, nor passes the width", () => {
    for (const text of ["\u001b".repeat(9), "\u{1f600}".repeat(9), "a\\b\u{e0041}".repeat(9)]) {
      for (let max = 1; max < 40; max += 1) {
        const cut = encodeWithinMiddle(text, max, text.slice(-5));
        expect(cut.length).toBeLessThanOrEqual(max);
        expect(cut).toMatch(
          /^(\\x1b|\u{1f600}|\\\\|\\u\{e0041\}|a|b)*…?(\\x1b|\u{1f600}|\\\\|\\u\{e0041\}|a|b)*$/u,
        );
      }
    }
  });
});
