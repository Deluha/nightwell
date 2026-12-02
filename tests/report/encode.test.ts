import { describe, expect, test } from "vitest";
import { encodeForTerminal, encodeWithin } from "../../src/report/encode.ts";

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

  test("leaves ordinary text, including non-ASCII letters and markup, alone", () => {
    const text = "ünï <b>x</b> ::error::boom 'q' \"d\"";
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
