import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { analyze, loadRulePack, parseSnapshot } from "../../src/index.ts";
import { validateDocument } from "../../src/model/validate.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";

const RULE = "db.vault.secret";
const snapshot = () => parseSnapshot(readFileSync(SNAPSHOT_PATH, "utf8"));
const vault = (report: ReturnType<typeof analyze>) => ({
  summary: report.rules.find((rule) => rule.id === RULE),
  finding: report.findings.find((finding) => finding.rule_id === RULE),
});

describe("the self_hosted override", () => {
  test("applies when the deployment is self-hosted or local", () => {
    const report = analyze(snapshot(), loadRulePack());
    expect(report.platform?.deployment).toBe("self-hosted-or-local");
    const { summary, finding } = vault(report);
    expect(finding?.tie_kind).toBe("postgres-extension");
    expect(finding?.severity).toBe("needs-replacement");
    expect(summary?.wording).toBe("self-hosted");
    expect(finding?.sources[0]?.url).toContain("docker/docker-compose.yml");
  });

  test("does not apply on a hosted deployment", () => {
    const hosted = snapshot();
    hosted.header.platform_host = true;
    const report = analyze(hosted, loadRulePack());
    expect(report.platform?.deployment).toBe("hosted");
    const { summary, finding } = vault(report);
    expect(finding?.tie_kind).toBe("hosted-platform");
    expect(summary?.wording).toBe("hosted");
  });

  test("does not apply when the deployment is unknown, and the report says so", () => {
    const unknown = snapshot();
    for (const entry of unknown.coverage) {
      if (entry.query === "schemas") entry.status = "no-privilege";
    }
    const report = analyze(unknown, loadRulePack());
    expect(report.platform?.deployment).toBe("unknown");
    const { summary, finding } = vault(report);
    expect(finding?.tie_kind).toBe("hosted-platform");
    expect(summary?.wording).toBe("hosted-deployment-unknown");
  });

  test("the rule-file schema rejects a self_hosted severity", () => {
    const own = loadRulePack().rules.find((rule) => rule.id === RULE);
    const document = (selfHosted: object) => ({
      schema_version: 1,
      family: "vault",
      rules: [{ ...own, self_hosted: selfHosted }],
    });
    const allowed = { ...own?.self_hosted };
    expect(validateDocument("rule-file", document(allowed))).toEqual([]);
    const problems = validateDocument(
      "rule-file",
      document({ ...allowed, severity: "informational" }),
    );
    expect(problems.join("\n")).toContain("severity");
  });
});
