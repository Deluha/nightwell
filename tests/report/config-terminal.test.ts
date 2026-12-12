import { describe, expect, test } from "vitest";
import { render, type AuditReport, type Finding } from "../../src/index.ts";
import { finding, report as sample } from "../model/samples.ts";

const base = sample as unknown as AuditReport;
const make = (name: string, suppression?: Finding["suppression"]): Finding => ({
  ...(finding as unknown as Finding),
  id: name.padEnd(16, "0"),
  subject: { kind: "function", schema: "app", name, signature: "", parent: null },
  ...(suppression === undefined ? {} : { suppression }),
});
const config = { path: "nightwell.config.json", digest: `sha256:${"a".repeat(64)}`, rules_off: [] };
const text = (findings: Finding[], withConfig: AuditReport["config"] = config): string =>
  render({ ...base, config: withConfig, findings }, "terminal");

describe("the terminal summary with suppressions", () => {
  test("a suppressed finding is left out of the listing and the counts, and counted in a line", () => {
    const out = text([
      make("kept"),
      make("hidden", { reason: "accepted", expires: null, expired: false }),
      make("also", { reason: "accepted", expires: "2099-01-01", expired: false }),
    ]);
    expect(out).toContain("app.kept");
    expect(out).not.toContain("app.hidden");
    expect(out).not.toContain("app.also");
    expect(out).toContain("2 findings suppressed by nightwell.config.json");
    expect(out).not.toContain("accepted");
  });

  test("one suppressed finding is worded in the singular", () => {
    const out = text([make("hidden", { reason: "r", expires: null, expired: false })]);
    expect(out).toContain("1 finding suppressed by nightwell.config.json");
  });

  test("an expired suppression shows its finding, marked, and counts it", () => {
    const out = text([make("late", { reason: "r", expires: "2020-01-01", expired: true })]);
    expect(out).toContain("app.late() (suppression expired)");
    expect(out).not.toContain("suppressed by");
  });

  test("the configuration's path, digest and switched-off rules are stated", () => {
    const out = text([], { ...config, rules_off: [{ id: "db.a.b", reason: "r" }] });
    expect(out).toContain("Config    nightwell.config.json");
    expect(out).toContain(`digest: sha256:${"a".repeat(64)}   rules switched off: 1`);
    expect(text([], null)).not.toContain("Config ");
  });

  test("a path from outside the process is encoded", () => {
    const out = text([], { ...config, path: "a\u001b[31mb.json" });
    expect(out).not.toContain("\u001b");
  });
});
