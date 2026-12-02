import { describe, expect, test } from "vitest";
import { InputFormatError, parseReport, parseSnapshot } from "../../src/index.ts";
import { MAX_DOCUMENT_BYTES } from "../../src/model/parse.ts";
import { report, snapshot } from "../model/samples.ts";

const SECRET = "nwc_hostile_value_7731";

function failure(call: () => unknown): InputFormatError {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(InputFormatError);
    return error as InputFormatError;
  }
  throw new Error("the text was accepted");
}

describe.each([
  ["parseSnapshot", parseSnapshot, "snapshot", snapshot],
  ["parseReport", parseReport, "report", report],
] as const)("%s", (_, parse, name, sample) => {
  test("returns a valid document", () => {
    expect(parse(JSON.stringify(sample))).toEqual(sample);
  });

  test("refuses text over 64 MiB before it parses it", () => {
    const error = failure(() => parse(" ".repeat(MAX_DOCUMENT_BYTES + 1)));
    expect(error.message).toBe(`The ${name} is larger than 64 MiB.`);
    expect(parse(`${" ".repeat(MAX_DOCUMENT_BYTES - 1000)}${JSON.stringify(sample)}`)).toEqual(
      sample,
    );
    // Parsing a document of the full 64 MiB takes several seconds on a shared CI runner.
  }, 60_000);

  test("counts the size in bytes, not characters", () => {
    const text = `"${"é".repeat(MAX_DOCUMENT_BYTES / 2)}"`;
    expect(text.length).toBeLessThan(MAX_DOCUMENT_BYTES);
    expect(failure(() => parse(text)).message).toContain("larger than 64 MiB");
  }, 60_000);

  test("refuses nesting deeper than 64 levels, without reading brackets inside strings", () => {
    const deep = (levels: number) => "[".repeat(levels) + "]".repeat(levels);
    expect(failure(() => parse(deep(65))).message).toContain("deeper than 64");
    expect(failure(() => parse(deep(64))).message).toContain("does not match");
    const quoted = JSON.stringify({ ...sample, label: `${"[".repeat(100)}\\"[`, extra: 1 });
    expect(failure(() => parse(quoted)).message).toContain("does not match");
  });

  test("an invalid text is reported without its content", () => {
    const error = failure(() => parse(`{"a": ${SECRET}`));
    expect(error.message).toBe(`The ${name} is not valid JSON.`);
    expect(error.problems).toEqual([]);
  });

  test("a schema failure lists at most 20 problems and repeats no value", () => {
    const hostile = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, SECRET]));
    const error = failure(() =>
      parse(JSON.stringify({ ...sample, ...hostile, schema_version: SECRET })),
    );
    expect(error.problems).toHaveLength(20);
    expect(JSON.stringify([error.message, error.problems])).not.toContain(SECRET);
    expect(error.file).toBeNull();
  });

  test("refuses a value of the wrong type", () => {
    expect(failure(() => parse("null")).problems.length).toBeGreaterThan(0);
  });
});
