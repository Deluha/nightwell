import { parse } from "yaml";
import { loadRulePack } from "../src/engine/pack.ts";
import { InputFormatError } from "../src/model/errors.ts";
import type { RulePack } from "../src/model/rule.ts";
import { manifestEntries, MANIFEST_PATH } from "../tests/fixture/manifest.ts";
import { checkRules, type LoadedWords, type RulesInput } from "./checkers/rules.ts";
import { loadCodeFindings, loadVariants } from "./lib/variants.ts";
import type { Problem } from "./lib/problem.ts";
import { readJson, readText, report } from "./lib/repo.ts";

const PACK_DIR = "packs";
const PACK_MANIFEST = `${PACK_DIR}/manifest.yaml`;
const CODE_PACK = `${PACK_DIR}/code.yaml`;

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
  input = {
    pack,
    files: ruleFiles(pack),
    loaded: readJson("scripts/data/loaded-words.json") as LoadedWords,
    variants: loadVariants(pack),
    code: [await loadCodeFindings(pack), await loadCodeFindings(pack)],
    entries: manifestEntries(),
    manifestFile: MANIFEST_PATH,
    packManifest: { file: PACK_MANIFEST, text: readText(PACK_MANIFEST) },
    codePack: { file: CODE_PACK, text: readText(CODE_PACK) },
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
