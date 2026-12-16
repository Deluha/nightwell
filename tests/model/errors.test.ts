import { describe, expect, test } from "vitest";
import {
  ConfigurationError,
  ConnectionError,
  DeadlineError,
  InputFormatError,
  NightwellError,
  RuntimeError,
  StatementFailure,
  UsageError,
} from "../../src/model/index.ts";

describe("typed errors", () => {
  const cases: [NightwellError, string, string][] = [
    [new UsageError("m"), "usage", "UsageError"],
    [new ConfigurationError("m"), "configuration", "ConfigurationError"],
    [new InputFormatError("m", null, []), "configuration", "InputFormatError"],
    [new ConnectionError("m", "other"), "connection", "ConnectionError"],
    [new RuntimeError("m"), "runtime", "RuntimeError"],
    [new DeadlineError("m"), "runtime", "DeadlineError"],
    [new StatementFailure("42501"), "runtime", "StatementFailure"],
  ];
  test.each(cases)("%s has its kind and name", (error, kind, name) => {
    expect(error).toBeInstanceOf(NightwellError);
    expect(error).toBeInstanceOf(Error);
    expect(error.kind).toBe(kind);
    expect(error.name).toBe(name);
  });

  test("the subclasses keep their parents", () => {
    expect(new InputFormatError("m", null, [])).toBeInstanceOf(ConfigurationError);
    expect(new DeadlineError("m")).toBeInstanceOf(RuntimeError);
  });

  test("a statement failure carries its SQLSTATE and no text of the server", () => {
    const error = new StatementFailure("42501");
    expect(error).toBeInstanceOf(RuntimeError);
    expect(error.sqlstate).toBe("42501");
    expect(error.message).not.toContain("42501");
  });

  test("an input format error carries its file and at most 20 problems", () => {
    const problems = Array.from({ length: 30 }, (_, index) => `problem ${index}`);
    const error = new InputFormatError("bad", "a.json", problems);
    expect(error.file).toBe("a.json");
    expect(error.problems).toHaveLength(20);
    expect(error.problems[0]).toBe("problem 0");
  });
});
