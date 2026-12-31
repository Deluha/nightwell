import { describe, expect, test } from "vitest";
import { OUTPUT_FORMATS, parseReport, render, type AuditReport } from "../../src/index.ts";
import { report } from "../model/samples.ts";

const sample = report as unknown as AuditReport;

describe("render", () => {
  test("the forms are the terminal summary, json, markdown, html and sarif", () => {
    expect(OUTPUT_FORMATS).toEqual(["terminal", "json", "markdown", "html", "sarif"]);
  });

  test("is deterministic: sorted keys, two-space indent, a trailing newline", () => {
    const text = render(sample, "json");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.startsWith('{\n  "code"')).toBe(true);
    const reordered = Object.fromEntries(
      Object.entries(sample).reverse(),
    ) as unknown as AuditReport;
    expect(render(reordered, "json")).toBe(text);
    expect(render(sample, "json", {})).toBe(text);
    expect(parseReport(text)).toEqual(sample);
  });

  test("escapes every character a terminal acts on, so the text round-trips", () => {
    const hostile = "a\u001b[31m\u007f\u0085‮b c​d﻿\ud800";
    const withHostile: AuditReport = {
      ...sample,
      label: hostile,
      not_assessed: [hostile],
    };
    const text = render(withHostile, "json");
    // Only the newlines between lines remain as control characters.
    const unsafe = text.split("").filter((character) => {
      const code = character.charCodeAt(0);
      return (
        (code < 0x20 && code !== 0x0a) ||
        (code >= 0x7f && code <= 0x9f) ||
        (code >= 0x2028 && code <= 0x202e)
      );
    });
    expect(unsafe).toEqual([]);
    expect(text).toContain("\\u001b");
    expect(text).toContain("\\u202e");
    expect(text).toContain("\\ud800");
    expect((JSON.parse(text) as AuditReport).label).toBe(hostile);
  });
});
