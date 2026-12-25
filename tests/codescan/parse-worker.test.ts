import { expect, test, vi } from "vitest";
import { extract } from "../../src/codescan/parse-worker.ts";
import { LimitReached } from "../../src/codescan/table.ts";

const fault = vi.hoisted(() => ({ error: new Error() }));
vi.mock("../../src/codescan/extract.ts", () => ({
  extractFacts: () => {
    throw fault.error;
  },
}));

test.each<[string, Error, string]>([
  ["a cap", new LimitReached(), "resource-limit"],
  ["a stack overflow", new RangeError(), "resource-limit"],
  ["a fault", new TypeError("const secretValue"), "internal-error"],
])("%s in the walk gives its reason and no text", (_, error, reason) => {
  fault.error = error;
  const result = extract({} as Parameters<typeof extract>[0]);
  expect(result).toEqual({ ok: false, reason, line: null, column: null });
});
