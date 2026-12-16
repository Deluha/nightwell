import { readdirSync } from "node:fs";
import { loadModule, parseSync } from "libpg-query";
import { checkAllowList, checkQuery } from "./checkers/queries.ts";
import type { AllowList, DenyList } from "../src/collect/queries.ts";
import type { Problem } from "./lib/problem.ts";
import { readJson, readText, report } from "./lib/repo.ts";

const DIR = "queries";

await loadModule();
const allow = readJson(`${DIR}/allow-list.json`) as AllowList;
const deny = readJson(`${DIR}/deny-list.json`) as DenyList;

const problems: Problem[] = checkAllowList(allow);
const files = readdirSync(DIR).filter((name) => name.endsWith(".sql"));
if (files.length === 0) problems.push({ rule: "query", file: DIR, message: "holds no query" });
for (const name of files) {
  const file = `${DIR}/${name}`;
  const sql = readText(file);
  try {
    problems.push(...checkQuery(file, sql, parseSync(sql), allow, deny));
  } catch {
    problems.push({ rule: "query", file, message: "does not parse as PostgreSQL" });
  }
}

report("check-queries", problems);
