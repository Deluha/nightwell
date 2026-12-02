// The secret scanner allow-lists a few synthetic connection strings, and only under tests/collect/
// (.gitleaks.toml, owner 2026-12-02). This test keeps that block honest: it stays scoped to this
// directory, and each entry is an exact value that a test here uses.
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const DIR = "tests/collect";
const DESCRIPTION = "Synthetic connection strings in the collector's tests";

const block = (() => {
  const toml = readFileSync(".gitleaks.toml", "utf8");
  const start = toml.indexOf(`description = "${DESCRIPTION}"`);
  return start === -1
    ? ""
    : toml.slice(start, toml.indexOf("]\n", toml.indexOf("regexes", start)) + 1);
})();

const sources = readdirSync(DIR)
  .filter((file) => file.endsWith(".ts"))
  .map((file) => readFileSync(`${DIR}/${file}`, "utf8"))
  .join("\n");

const entries = [...block.matchAll(/'''(.*?)'''/g)].map((match) => match[1] ?? "");
const unescape = (pattern: string) => pattern.replace(/^\^|\$$/g, "").replace(/\\(.)/g, "$1");

test("the block applies only under tests/collect/ and needs path and value together", () => {
  expect(block).toContain(`paths = ['''^${DIR}/''']`);
  expect(block).toContain('condition = "AND"');
});

test("every entry is an exact value used by a test here", () => {
  const values = entries.filter((entry) => !entry.startsWith(`^${DIR}`));
  expect(values.length).toBeGreaterThan(0);
  for (const value of values) {
    expect(value).toMatch(/^\^postgres(ql)?:\/\/.*@\$$/);
    expect(sources).toContain(unescape(value));
  }
});
