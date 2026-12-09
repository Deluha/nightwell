// The secret scanner allow-lists a few synthetic connection strings and pooler hosts, and only
// under tests/collect/ (.gitleaks.toml; the owner's decisions are in qa-and-ci.md). This test keeps
// that block honest: it stays scoped to this directory, and each entry is an exact value that a
// test here uses, with every regex metacharacter escaped.
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const DIR = "tests/collect";
const DESCRIPTION = "Synthetic connection strings and pooler hosts in the collector's tests";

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
// A plain character, or a backslash and the character it escapes: no wildcard, class or repeat.
const LITERAL = String.raw`(?:[^\\.*+?()[\]{}|^$]|\\.)`;
const EXACT = new RegExp(
  String.raw`^\^(?:postgres(?:ql)?://${LITERAL}*@|[a-z0-9-]+\\\.pooler\\\.supabase\\\.com)\$$`,
);
const unescape = (pattern: string) => pattern.replace(/^\^|\$$/g, "").replace(/\\(.)/g, "$1");

test("the block applies only under tests/collect/ and needs path and value together", () => {
  expect(block).toContain(`paths = ['''^${DIR}/''']`);
  expect(block).toContain('condition = "AND"');
});

test("every entry is an exact value used by a test here", () => {
  const values = entries.filter((entry) => !entry.startsWith(`^${DIR}`));
  expect(values.length).toBeGreaterThan(0);
  for (const value of values) {
    expect(value).toMatch(EXACT);
    expect(sources).toContain(unescape(value));
  }
});

test("an entry with an unescaped wildcard is not exact", () => {
  for (const loose of [
    "^postgresql://postgres.pooler-dev:postgres@$",
    "^postgresql://.*@$",
    "^postgresql://u:pw@",
    "^aws-0-eu.pooler.supabase.com$",
  ]) {
    expect(loose).not.toMatch(EXACT);
  }
});
