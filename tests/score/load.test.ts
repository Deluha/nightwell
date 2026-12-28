import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { loadRulePack } from "../../src/engine/pack.ts";
import { FEATURE_AREAS } from "../../src/model/areas.ts";
import { InputFormatError } from "../../src/model/errors.ts";
import { loadScoreDefinition, parseScoreDefinition } from "../../src/score/load.ts";

const text = readFileSync("data/score/score.yaml", "utf8");

/** The shipped definition with one passage replaced. */
function changed(from: string, to: string): string {
  expect(text).toContain(from);
  return text.replace(from, to);
}

describe("the score definition", () => {
  test("the shipped document loads with every area and the stated bands", () => {
    const definition = loadScoreDefinition();
    expect(parseScoreDefinition(text)).toEqual(definition);
    expect(definition.definition_version).toBe(1);
    expect(definition.band_confidences).toEqual(["certain", "probable"]);
    expect(definition.bands).toEqual({
      low: { ties: 1 },
      medium: { ties: 10, redesign: 3 },
      high: { ties: 50, redesign: 10 },
    });
    expect(Object.keys(definition.areas)).toEqual([...FEATURE_AREAS]);
  });

  test("the REST share mirrors the conditions of the two exposure rules", () => {
    const share = loadScoreDefinition().areas.rest.share;
    const matches = loadRulePack()
      .rules.filter((rule) => rule.id.startsWith("db.rest.exposed-"))
      .map((rule) => rule.match);
    expect(matches).toHaveLength(2);
    const held = share && "any" in share.match ? share.match.any : [];
    expect(held).toHaveLength(2);
    expect(held).toEqual(expect.arrayContaining(matches));
  });

  test.each([
    ["an unknown key", "definition_version: 1", "definition_version: 1\nextra: 1"],
    ["another schema version", "schema_version: 1", "schema_version: 2"],
    [
      "a missing area",
      "  auth:\n    inputs: [database, code, project-config]\n    share: null\n",
      "",
    ],
    ["an unknown area", "  auth:", "  email:"],
    ["a duplicate area", "  storage:", "  auth:"],
    ["an unknown input", "inputs: [database, code]", "inputs: [database, dashboard]"],
    ["no inputs", "inputs: [database, code]", "inputs: []"],
    ["an unknown confidence", "[certain, probable]", "[certain, likely]"],
    ["a missing band", "  low: { ties: 1 }\n", ""],
    ["a zero threshold", "low: { ties: 1 }", "low: { ties: 0 }"],
    ["equal tie thresholds", "medium: { ties: 10,", "medium: { ties: 1,"],
    ["descending tie thresholds", "high: { ties: 50,", "high: { ties: 9,"],
    ["equal redesign thresholds", "ties: 50, redesign: 10", "ties: 50, redesign: 3"],
  ])("%s is refused", (_, from, to) => {
    expect(() => parseScoreDefinition(changed(from, to))).toThrow(InputFormatError);
  });

  test("text that is not YAML is refused", () => {
    expect(() => parseScoreDefinition("[")).toThrow(InputFormatError);
  });
});
