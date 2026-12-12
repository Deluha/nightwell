import { parse } from "yaml";
import { analyze } from "../src/engine/analyze.ts";
import { loadRulePack } from "../src/engine/pack.ts";
import { InputFormatError } from "../src/model/errors.ts";
import { parseSnapshot } from "../src/model/parse.ts";
import type { RulePack } from "../src/model/rule.ts";
import { manifestEntries, MANIFEST_PATH } from "../tests/fixture/manifest.ts";
import { PRIMARY_MAJOR, SNAPSHOT_VARIANTS, SNAPSHOT_PATH } from "../tests/snapshots/paths.ts";
import { checkRules, type LoadedWords, type RulesInput } from "./checkers/rules.ts";
import type { Problem } from "./lib/problem.ts";
import { readJson, readText, report } from "./lib/repo.ts";

const PACK_DIR = "packs";

/** The rule file of each rule id, read without validation: the pack loader has already validated them. */
function ruleFiles(pack: RulePack): Record<string, string> {
  const files: Record<string, string> = {};
  for (const file of pack.manifest.files) {
    const parsed = parse(readText(`${PACK_DIR}/${file}`)) as { rules?: { id: string }[] };
    for (const rule of parsed.rules ?? []) files[rule.id] ??= `${PACK_DIR}/${file}`;
  }
  return files;
}

const problems: Problem[] = [];
let input: RulesInput | undefined;
try {
  const pack = loadRulePack();
  const findings = analyze(parseSnapshot(readText(SNAPSHOT_PATH)), pack).findings;
  input = {
    pack,
    files: ruleFiles(pack),
    loaded: readJson("scripts/data/loaded-words.json") as LoadedWords,
    findings,
    variants: Object.values(SNAPSHOT_VARIANTS).map((variant) => ({
      major: variant.major,
      file: variant.snapshot,
      findings:
        variant.major === PRIMARY_MAJOR
          ? findings
          : analyze(parseSnapshot(readText(variant.snapshot)), pack).findings,
    })),
    entries: manifestEntries(),
    manifestFile: MANIFEST_PATH,
    today: new Date().toISOString().slice(0, 10),
  };
} catch (error) {
  const file = error instanceof InputFormatError ? error.file : null;
  const detail = error instanceof InputFormatError ? error.problems.join("; ") : "";
  problems.push({
    rule: "rules",
    file: file ?? PACK_DIR,
    message: `the pack or a snapshot does not load${detail === "" ? "" : `: ${detail}`}`,
  });
}
if (input !== undefined) problems.push(...checkRules(input));

report("check-rules", problems);
