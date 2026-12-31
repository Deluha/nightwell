// Reports and comparisons for the SARIF and annotation forms: one of every class of `check`.
import { type AuditReport, type Finding } from "../../src/index.ts";
import type { CheckDocument } from "../../src/model/baseline.ts";
import type { SarifCheck } from "../../src/report/sarif.ts";
import { inCode, inConfig, inDatabase, packOf, reportOf, rule, suppressed } from "../gate/build.ts";

export const RULES = [
  rule("db.t.a"),
  rule("db.t.hard", "needs-redesign"),
  rule("db.t.free", "portable"),
  { ...rule("db.t.trial"), status: "experimental" as const },
  rule("code.t.a"),
  rule("config.t.a"),
];
export const PACK = packOf(RULES);

export const found = {
  fresh: inDatabase("db.t.hard", "fresh", "needs-redesign"),
  raised: inCode("code.t.a", "web/app.ts", 3),
  changed: inConfig("config.t.a", "auth.enabled"),
  same: inDatabase("db.t.a", "same"),
  inline: suppressed(inCode("code.t.a", "web/inline.ts", 4), "inline"),
  external: suppressed(inDatabase("db.t.a", "external")),
  expired: suppressed(inDatabase("db.t.a", "expired"), undefined, true),
  free: inDatabase("db.t.free", "free", "portable"),
  trial: inDatabase("db.t.trial", "trial"),
  possible: { ...inCode("code.t.a", "web/maybe.ts", 9), confidence: "possible" as const },
};

export function formsReport(
  findings: Finding[] = Object.values(found),
  over: Partial<AuditReport> = {},
): AuditReport {
  const rules = RULES.filter((one) => findings.some((f) => f.rule_id === one.id)).map(
    ({ id, title, status, since, rationale, resolution, component }) => ({
      ...{ id, title, status, since, rationale, resolution, component },
      pack: "built-in",
    }),
  );
  return reportOf(findings, { rules, ...over });
}

export function checkDocument(over: Partial<CheckDocument> = {}): CheckDocument {
  const both = { baseline: "scanned", current: "scanned" } as const;
  return {
    schema_version: 1,
    tool: { name: "nightwell", version: "0.1.0" },
    result: "fail",
    fail_on: "needs-replacement",
    failing: ["new", "raised", "pack-changed", "gate-changed", "newly-skipped"],
    baseline: null,
    pack: { version: PACK.manifest.pack_version, digest: PACK.digest },
    inputs: { database: both, code: both, "project-config": both },
    new: [found.fresh, found.free, found.trial],
    raised: [found.raised],
    pack_changed: [found.changed],
    unchanged: [{ id: found.same.id, rule_id: found.same.rule_id }],
    suppressed: [],
    resolved: [{ id: "00000000000000aa", rule_id: "db.t.a" }],
    not_compared: [],
    experimental_rules: ["db.t.trial"],
    trusted_commit: null,
    gate_changed: [{ change: "rule-off-added", detail: "db.t.a" }],
    newly_skipped: [{ path: "web/big.ts", reason: "too-large" }],
    skipped_listed: { baseline: true, current: true },
    stale_suppressions: [],
    ...over,
  };
}

export const formsCheck = (over: Partial<CheckDocument> = {}): SarifCheck => ({
  document: checkDocument(over),
  rules: RULES,
});
