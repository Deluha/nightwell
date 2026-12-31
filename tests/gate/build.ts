// A small pack and findings of it, so that every class of a comparison can be asked for by hand.
import { analyze, loadRulePack, type AuditReport, type RulePack } from "../../src/index.ts";
import type { Severity } from "../../src/model/enumerations.ts";
import {
  codeFindingId,
  configFindingId,
  findingId,
  type Finding,
  type Subject,
} from "../../src/model/finding.ts";
import type { Rule } from "../../src/model/rule.ts";
import { completeSnapshot } from "../cli/harness.ts";

const real = loadRulePack();
const template = real.rules.find((rule) => rule.id.startsWith("db."));
if (template === undefined) throw new Error("test: no database rule");
const { id, title, area, category, status, since, match } = template;
const { verified, component, rationale, resolution, message, sources } = template;
const plain = {
  ...{ id, title, area, category, status, since, match },
  ...{ verified, component, rationale, resolution, message, sources },
};

export function rule(name: string, severity: Severity = "needs-replacement"): Rule {
  return { ...plain, id: name, severity, status: "stable", tie_kind: null };
}

export function packOf(
  rules: Rule[],
  retired: { id: string; replaced_by: string[] }[] = [],
): RulePack {
  return {
    ...real,
    rules,
    manifest: { ...real.manifest, changelog: [{ version: "0.2.0", added: [], retired }] },
  };
}

const sample = analyze(completeSnapshot(), real);

export function reportOf(findings: Finding[], over: Partial<AuditReport> = {}): AuditReport {
  return {
    ...sample,
    findings,
    inputs: { database: "scanned", code: "scanned", "project-config": "scanned" },
    coverage: [],
    ...over,
  };
}

function finding(
  ruleId: string,
  id: string,
  subject: Subject,
  location: Finding["location"],
  severity: Severity,
): Finding {
  return {
    id,
    rule_id: ruleId,
    area: plain.area,
    category: plain.category,
    severity,
    confidence: "certain",
    tie_kind: null,
    target: "static",
    subject,
    location,
    evidence: { fact_source: "catalog-dependency", matched: subject.name, path: [] },
    message: "a message",
    sources: [],
  };
}

export function inDatabase(
  ruleId: string,
  name: string,
  severity: Severity = "needs-replacement",
): Finding {
  const subject: Subject = {
    kind: "table",
    schema: "public",
    name,
    signature: null,
    parent: null,
  };
  return finding(ruleId, findingId(ruleId, subject), subject, { input: "database" }, severity);
}

export function inCode(ruleId: string, file: string, ordinal = 1, call = "a.b"): Finding {
  const subject: Subject = {
    kind: "code-call",
    schema: null,
    name: call,
    signature: null,
    parent: file,
  };
  const id = codeFindingId(ruleId, { file, symbol: null, call }, ordinal);
  const location = { input: "code" as const, file, line: ordinal, column: 1, symbol: null };
  return finding(ruleId, id, subject, location, "needs-replacement");
}

export function inConfig(ruleId: string, key: string): Finding {
  const file = "config.toml";
  const subject: Subject = {
    kind: "config-key",
    schema: null,
    name: key,
    signature: null,
    parent: file,
  };
  const location = { input: "project-config" as const, file, key };
  return finding(
    ruleId,
    configFindingId(ruleId, file, key),
    subject,
    location,
    "needs-replacement",
  );
}

export const suppressed = (one: Finding, by?: "inline", expired = false): Finding => ({
  ...one,
  suppression: { reason: "accepted", expires: null, expired, ...(by && { by }) },
});
