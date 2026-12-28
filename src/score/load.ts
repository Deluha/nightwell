// The score definition that ships with the package; no caller names another file.
import { fileURLToPath } from "node:url";
import { decode, readPackFile } from "../engine/pack.ts";
import { parseYaml } from "../engine/yaml.ts";
import { InputFormatError } from "../model/errors.ts";
import type { ScoreDefinition } from "../model/score.ts";
import { validateDocument } from "../model/validate.ts";

const DIRECTORY = new URL("../../data/score/", import.meta.url);
const FILE = "score.yaml";

function refuse(problem: string, problems: string[] = [problem]): never {
  throw new InputFormatError(`${JSON.stringify(FILE)}: ${problem}.`, FILE, problems);
}

/** A threshold a band states is above the same threshold of every band below it. */
function assertAscending({ bands }: ScoreDefinition): void {
  const ordered = [bands.low, bands.medium, bands.high];
  for (const threshold of ["ties", "redesign"] as const) {
    let below = 0;
    for (const band of ordered) {
      const value = band[threshold];
      if (value === undefined) continue;
      if (value <= below) refuse(`the ${threshold} thresholds of the bands must ascend`);
      below = value;
    }
  }
}

/** The definition a document holds; throws an `InputFormatError` for any other text. */
export function parseScoreDefinition(text: string): ScoreDefinition {
  const document = parseYaml(text, FILE);
  const problems = validateDocument("score-definition", document);
  if (problems.length > 0) refuse("it does not match the score-definition schema", problems);
  const definition = document as ScoreDefinition;
  assertAscending(definition);
  return definition;
}

export function loadScoreDefinition(): ScoreDefinition {
  return parseScoreDefinition(decode(FILE, readPackFile(fileURLToPath(DIRECTORY), FILE)));
}
