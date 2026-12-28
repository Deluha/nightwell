import type { FeatureArea } from "../../src/model/areas.ts";
import type { InputStatus } from "../../src/model/enumerations.ts";
import type { Finding } from "../../src/model/finding.ts";
import type { AuditReport, RuleSummary } from "../../src/model/report.ts";
import type { AreaScore, Score } from "../../src/model/score.ts";
import { computeScore, type Shares } from "../../src/score/compute.ts";
import { loadScoreDefinition } from "../../src/score/load.ts";

const definition = loadScoreDefinition();

/** A certain tie of the database area on the function `public.<name>`. */
export function dbFinding(name: string, extra: Partial<Finding> = {}): Finding {
  return {
    id: "0123456789abcdef",
    rule_id: "db.test.rule",
    area: "database",
    category: "function-call",
    severity: "needs-replacement",
    confidence: "certain",
    tie_kind: "open-source-service",
    target: "static",
    subject: { kind: "function", schema: "public", name, signature: "", parent: null },
    location: { input: "database" },
    evidence: { fact_source: "token-stream", matched: "m", path: [] },
    message: "m",
    sources: [],
    ...extra,
  };
}

export const codeFinding = (file: string, line: number, column: number): Finding =>
  dbFinding("call", { location: { input: "code", file, line, column, symbol: null } });

export const configFinding = (file: string, key: string): Finding =>
  dbFinding("key", { location: { input: "project-config", file, key } });

export const inputs = (
  database: InputStatus,
  code: InputStatus = "scanned",
  config: InputStatus = "scanned",
): AuditReport["inputs"] => ({ database, code, "project-config": config });

export function scoreOf(
  findings: Finding[],
  given: {
    inputs?: AuditReport["inputs"];
    rules?: Pick<RuleSummary, "id" | "status">[];
    shares?: Shares;
  } = {},
): Score {
  const report = {
    inputs: given.inputs ?? inputs("scanned"),
    findings,
    rules: (given.rules ?? []) as RuleSummary[],
  };
  return computeScore(definition, report, given.shares ?? {});
}

export function area(score: Score, name: FeatureArea): AreaScore {
  const found = score.areas.find((entry) => entry.area === name);
  if (found === undefined) throw new Error(`no area ${name}`);
  return found;
}
