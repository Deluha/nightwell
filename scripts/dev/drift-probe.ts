// The drift watch's first half: compares the running fixture, started on the newest CLI and images, with
// the committed snapshot and writes one result file.
//   node scripts/dev/drift-probe.ts <result file> <started|start-failed>
// To try it by hand: NIGHTWELL_FIXTURE_LATEST=1 npm run fixture:start, then this script.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveInventory, fingerprintOf } from "../../src/engine/inventory.ts";
import { analyze, collectSnapshot, loadRulePack, parseSnapshot } from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { type Subject, subjectDisplay } from "../../src/model/finding.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { FIXTURE_DATABASE_URL } from "../../tests/collect/fixture-url.ts";
import { SNAPSHOT_PATH } from "../../tests/snapshots/paths.ts";
import {
  difference,
  type DriftArea,
  type DriftDifference,
  type DriftResult,
  driftText,
  writeResult,
} from "./drift-result.ts";

const MANIFEST_TEST = "tests/fixture/manifest.live.test.ts";

const nameSubject = (subject: Subject): string => `${subject.kind} ${subjectDisplay(subject)}`;

// The keys that tell one entry of a snapshot section from another. The grantee and privilege come before
// the signature, so that a long one does not cut them off; a long `from` or `to` can still be cut.
const IDENTITY = [
  "query",
  "status",
  "role",
  "on",
  "object_type",
  "provider",
  "grantee",
  "privilege",
  "grantor",
  "schema",
  "table",
  "name",
  "signature",
  "server",
  "database",
  "from",
  "to",
  "id",
] as const;

/** A snapshot entry's section and identity; a referenced object is named as a subject. */
function entryName(section: string, entry: unknown): string {
  const row = (entry ?? {}) as Record<string, unknown>;
  const parts = IDENTITY.map((key) => row[key])
    .map((part) =>
      typeof part === "object" && part !== null ? nameSubject(part as Subject) : part,
    )
    .filter((part) => typeof part === "string" && part !== "");
  return [section, ...parts].join(" ");
}

/** Every entry of a snapshot by its content, with a name to find it by; a changed entry has two contents. */
export function entriesOf(snapshot: CatalogSnapshot): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [section, value] of Object.entries(snapshot) as [string, unknown][]) {
    if (section === "header") continue;
    for (const item of Array.isArray(value) ? (value as unknown[]) : [value]) {
      entries.set(`${section} ${canonicalJson(item)}`, entryName(section, item));
    }
  }
  return entries;
}

interface TestReport {
  testResults: {
    status: string;
    message: string;
    assertionResults: { title: string; status: string; failureMessages: string[] }[];
  }[];
}

interface Lookups {
  missing: string[];
  notLookedUp: { id: string; reason: string }[];
}

/**
 * The manifest entries that the test did not find, and those it could not look up, from vitest's JSON
 * report. Throws when the test did not run.
 */
export function missingEntries(report: string): Lookups {
  const { testResults } = JSON.parse(report) as TestReport;
  const tests = testResults.flatMap((file) => file.assertionResults);
  const outsideATest = testResults.some(
    (file) =>
      file.message !== "" ||
      (file.status !== "passed" && file.assertionResults.every((test) => test.status !== "failed")),
  );
  if (tests.length === 0 || outsideATest) throw new Error("the manifest test did not run");
  const lookups: Lookups = { missing: [], notLookedUp: [] };
  for (const { title, status, failureMessages } of tests) {
    if (status === "passed") continue;
    const id = title.replace(/ exists in the running fixture$/, "");
    // An entry that is not there fails the test's assertion; a query that could not be made, or ran
    // out of time, fails with another error.
    const other = failureMessages.find((message) => !message.startsWith("AssertionError"));
    if (status === "failed" && failureMessages.length > 0 && other === undefined) {
      lookups.missing.push(id);
    } else {
      const reason = other?.split("\n")[0] ?? `no failure message, status ${status}`;
      lookups.notLookedUp.push({ id, reason });
    }
  }
  return lookups;
}

/** The manifest area; calls `partly` and logs each entry when some were not looked up. */
export function manifestDifference(report: string, partly: () => void): DriftDifference | null {
  const { missing, notLookedUp } = missingEntries(report);
  // The text is from the software under watch: cleaned, and never at the start of a line, it can give
  // the runner no command.
  for (const { id, reason } of notLookedUp) {
    console.error(`manifest entry not looked up: ${driftText(id)}: ${driftText(reason)}`);
  }
  if (notLookedUp.length > 0) partly();
  return difference("manifest", [], missing);
}

function manifestReport(): string {
  const directory = mkdtempSync(join(tmpdir(), "nightwell-drift-"));
  const output = join(directory, "manifest.json");
  try {
    spawnSync(
      process.execPath,
      [
        "node_modules/vitest/vitest.mjs",
        "run",
        MANIFEST_TEST,
        "--reporter=json",
        `--outputFile=${output}`,
      ],
      { env: { ...process.env, NIGHTWELL_LIVE: "1" }, stdio: "inherit" },
    );
    return readFileSync(output, "utf8");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

type Comparison = Pick<DriftResult, "outcome" | "differences" | "incomplete">;
type Area = readonly [DriftArea, (partly: () => void) => DriftDifference | null];

/**
 * Runs each area on its own. One that throws, which is logged, or that says it compared only partly, is
 * named; what every area found is kept.
 */
export function compareAreas(areas: readonly Area[]): Comparison {
  const differences: DriftDifference[] = [];
  const incomplete = new Set<DriftArea>();
  for (const [name, area] of areas) {
    try {
      const found = area(() => incomplete.add(name));
      if (found !== null) differences.push(found);
    } catch (error) {
      console.error(error);
      incomplete.add(name);
    }
  }
  const outcome = incomplete.size === 0 ? "compared" : "compare-failed";
  return { outcome, differences, incomplete: [...incomplete] };
}

/** Logs each query that was complete for the committed snapshot and is not now; true when any is. */
function queriesNotComplete(committed: CatalogSnapshot, fresh: CatalogSnapshot): boolean {
  const now = new Map(fresh.coverage.map((entry) => [entry.query, entry]));
  let any = false;
  for (const { query, status } of committed.coverage) {
    const entry = now.get(query);
    if (status !== "complete" || entry?.status === "complete") continue;
    const detail = entry?.detail ? `: ${driftText(entry.detail)}` : "";
    console.error(
      `collector query not complete: ${driftText(query)}: ${driftText(entry?.status ?? "absent")}${detail}`,
    );
    any = true;
  }
  return any;
}

/** Every area of two snapshots, and of the manifest; `manifest` gives vitest's JSON report. */
export function compareSnapshots(
  committed: CatalogSnapshot,
  fresh: CatalogSnapshot,
  manifest: () => string,
): Comparison {
  const pack = loadRulePack();
  const before = entriesOf(committed);
  const after = entriesOf(fresh);

  const versions = (snapshot: CatalogSnapshot): string[] => {
    const print = fingerprintOf(snapshot);
    return [
      `server ${String(print.server_version_num)}`,
      ...print.extensions.map(({ name, version }) => `extension ${name} ${version}`),
      `auth migration ${print.auth_migration ?? "none"}`,
      `storage migration ${print.storage_migration ?? "none"}`,
    ];
  };
  const findings = (snapshot: CatalogSnapshot): string[] =>
    analyze(snapshot, pack).findings.map(
      (finding) => `${finding.rule_id} ${nameSubject(finding.subject)}`,
    );
  const inventory = (snapshot: CatalogSnapshot): string[] => {
    const derived = deriveInventory(snapshot, {
      image: "",
      managedSchemas: pack.manifest.platform.managed_schemas,
    });
    return [
      ...derived.objects.map(nameSubject),
      ...derived.database_grants.map(
        ({ grantee, privilege }) => `database ${privilege} ${grantee}`,
      ),
    ];
  };

  // All four: rules and inventory draw on many queries, so no one query belongs to one area.
  const unread = queriesNotComplete(committed, fresh);
  const collected = (name: DriftArea, found: () => DriftDifference | null): Area => [
    name,
    (partly) => {
      if (unread) partly();
      return found();
    },
  ];

  return compareAreas([
    collected("versions", () => difference("versions", versions(committed), versions(fresh))),
    collected("rules", () => difference("rules", findings(committed), findings(fresh))),
    collected("inventory", () => difference("inventory", inventory(committed), inventory(fresh))),
    collected("snapshot", () =>
      difference(
        "snapshot",
        before.keys(),
        after.keys(),
        (key) => after.get(key) ?? before.get(key) ?? key,
      ),
    ),
    ["manifest", (partly) => manifestDifference(manifest(), partly)],
  ]);
}

async function compare(): Promise<Comparison> {
  const committed = parseSnapshot(readFileSync(SNAPSHOT_PATH, "utf8"));
  const fresh = await collectSnapshot({ connectionString: FIXTURE_DATABASE_URL });
  return compareSnapshots(committed, fresh, manifestReport);
}

/** The run's comparison: none when the fixture did not start, or when `run` fails, which is logged. */
export async function comparisonOf(
  started: boolean,
  run: () => Promise<Comparison>,
): Promise<Comparison> {
  const none = { differences: [], incomplete: [] };
  if (!started) return { outcome: "start-failed", ...none };
  try {
    return await run();
  } catch (error) {
    console.error(error);
    return { outcome: "compare-failed", ...none };
  }
}

const run = (command: string, args: string[]): string[] => {
  try {
    return execFileSync(command, args, { encoding: "utf8" }).trim().split("\n");
  } catch {
    return [];
  }
};

async function main(): Promise<void> {
  const [path, started] = process.argv.slice(2);
  if (path === undefined || (started !== "started" && started !== "start-failed")) {
    throw new Error("usage: drift-probe.ts <result file> <started|start-failed>");
  }

  const comparison = await comparisonOf(started === "started", compare);
  const images = run("docker", ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"]);
  writeFileSync(
    path,
    writeResult({
      ...comparison,
      cli: run("npm", ["exec", "--yes", "supabase@latest", "--", "--version"]).at(-1) ?? "unknown",
      images: images.filter((image) => image.includes("supabase/")).sort(),
    }),
  );
}

if (import.meta.main) await main();
