// The reports the report tests and the browser test render.
import { analyze, loadRulePack, type AuditReport } from "../../src/index.ts";
import { primaryReport } from "./primary.ts";

const WHEN = "2026-12-02T00:00:00.000Z";
export const pinned = (report: AuditReport): AuditReport => ({ ...report, created_at: WHEN });

export function incomplete(): AuditReport {
  const report = primaryReport();
  report.inputs.database = "incomplete";
  report.coverage = [
    ...report.coverage,
    { query: "relations", status: "no-privilege", rows: 0, detail: "permission denied" },
  ];
  return pinned(report);
}

export const nothingScanned = (): AuditReport => pinned(analyze(null, loadRulePack()));

/** Every field a report can carry, filled: what the primary report leaves out is added. */
export function full(joined: AuditReport): AuditReport {
  const report = structuredClone(joined);
  const [first, second] = report.findings;
  if (first === undefined || second === undefined) throw new Error("no findings");
  first.suppression = { reason: "kept for now", by: "inline", expires: null, expired: false };
  second.suppression = { reason: "was kept", expires: "2026-01-01", expired: true };
  report.config = {
    path: "nightwell.config.json",
    digest: `sha256:${"0".repeat(64)}`,
    rules_off: [{ id: "db.vault.secret", reason: "not used" }],
  };
  report.pack.external = [{ name: "extra", version: "1", digest: `sha256:${"1".repeat(64)}` }];
  report.tls = "unverified";
  report.coverage = [
    ...report.coverage,
    { query: "relations", status: "no-privilege", rows: 0, detail: "permission denied" },
  ];
  report.installed_shims = [
    {
      id: "auth-helpers",
      version: 1,
      shipped_version: 2,
      state: "outdated",
      dependents: [first.subject],
    },
  ];
  return report;
}

export const PAYLOAD =
  'zzMARK<script>alert(1)</script>"><img src=x onerror=alert(1)></style></script>]]>```a`|b\\|c\n# h ![x](http://x) @name javascript:alert(1) www.x.test\u202e\u0007 &commat;x &rlm; &lt;b&gt; &#64;x';

// The keys whose values come from a closed enumeration of the tool's own.
const ENUMERATED = new Set(
  (
    "area areas category severity confidence tie_kind target kind status input fact_source deployment " +
    "inventory state by source basis wording tls options because facts band"
  ).split(" "),
);

/** The report with every string outside the enumerations that `pick` takes replaced. */
export function poisoned(report: AuditReport, pick: (path: string) => boolean): AuditReport {
  const walk = (value: unknown, path: string, key: string): unknown => {
    if (typeof value === "string") {
      // The state of each input is enumerated too, under the input's own name.
      const closed = ENUMERATED.has(key) || path.startsWith(".inputs.");
      return !closed && pick(path) ? `${PAYLOAD}${value}` : value;
    }
    if (Array.isArray(value)) return value.map((entry) => walk(entry, `${path}[]`, key));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [name, walk(entry, `${path}.${name}`, name)]),
    );
  };
  return walk(report, "", "") as AuditReport;
}
