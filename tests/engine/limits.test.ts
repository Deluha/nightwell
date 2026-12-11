import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Redactor } from "../../src/collect/redact.ts";
import { buildSnapshot, shedToLimit } from "../../src/collect/snapshot.ts";
import { analyze } from "../../src/engine/analyze.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { parseSnapshot } from "../../src/model/parse.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";

const fixture = parseSnapshot(readFileSync("tests/snapshots/fixture-pg17.json", "utf8"));
const pack = loadRulePack();
const ids = (snapshot: CatalogSnapshot): Set<string> =>
  new Set(analyze(snapshot, pack).findings.map((finding) => finding.id));

const LISTS = [
  ["relations", "relations"],
  ["routines", "routines"],
  ["policies", "policies"],
  ["dependencies", "dependencies"],
  ["constraints", "constraints"],
  ["triggers", "triggers"],
  ["comments", "comments"],
] as const;

/** The list cut to half, with its coverage entry as the collector writes it when a read stops at a limit. */
function halved(list: (typeof LISTS)[number][0], query: string): CatalogSnapshot {
  const kept = (fixture[list] as readonly unknown[]).slice(0, Math.floor(fixture[list].length / 2));
  return {
    ...fixture,
    [list]: kept,
    coverage: fixture.coverage.map((entry) =>
      entry.query === query
        ? { ...entry, status: "limit-exceeded", rows: kept.length, detail: "row limit" }
        : entry,
    ),
  };
}

describe("a snapshot cut at a limit reports no finding the whole read would not", () => {
  const full = ids(fixture);

  test("the fixture reports findings, and its cut lists are not empty", () => {
    expect(full.size).toBeGreaterThan(0);
    for (const [list] of LISTS) expect(fixture[list].length).toBeGreaterThan(1);
  });

  test.each(LISTS)("%s cut to half", (list, query) => {
    const gained = [...ids(halved(list, query))].filter((id) => !full.has(id));
    expect(gained).toEqual([]);
  });

  test.each([0.9, 0.5, 0.2])("shed to %s of its size", (share) => {
    const size = Buffer.byteLength(canonicalJson(fixture), "utf8");
    const cut = shedToLimit(fixture, Math.floor(size * share));
    expect(cut).not.toBe(fixture);
    const gained = [...ids(cut)].filter((id) => !full.has(id));
    expect(gained).toEqual([]);
  });

  test("shedding keeps every routine and names the bodies left out", () => {
    const size = Buffer.byteLength(canonicalJson(fixture), "utf8");
    const cut = shedToLimit(fixture, Math.floor(size * 0.5));
    expect(cut.routines.map((r) => r.signature)).toEqual(fixture.routines.map((r) => r.signature));
    const entry = cut.coverage.find((candidate) => candidate.query === "routines");
    expect(entry?.status).toBe("limit-exceeded");
    expect(entry?.detail).toContain("left out at the snapshot size limit");
  });
});

describe("a setting over the field cap", () => {
  const SETTING = "pgrst.db_schemas";
  const withSettings = (settings: string[], overCap: boolean): CatalogSnapshot => {
    const built = buildSnapshot(
      {
        "role-settings": [
          {
            page_key: "1",
            role_name: "authenticator",
            database_name: null,
            settings,
            over_cap: overCap,
          },
        ],
        roles: [
          {
            page_key: "1",
            name: "authenticator",
            superuser: false,
            bypass_rls: false,
            can_login: true,
          },
        ],
      },
      {
        toolVersion: "9",
        label: null,
        serverVersionNum: 170012,
        createdAt: "2026-12-02T00:00:00.000Z",
        tls: "none",
        platformHost: false,
        connectingRole: {
          superuser: false,
          bypass_rls: false,
          owns_user_tables: false,
          can_write: false,
        },
        coverage: [{ query: "role-settings", status: "complete", rows: 1, detail: null }],
        redactor: new Redactor({ exact: [], prefix: [] }, [SETTING]),
      },
    );
    return {
      ...fixture,
      roles: fixture.roles.map((role) =>
        role.name === "authenticator"
          ? { ...role, settings: built.roles[0]?.settings ?? [] }
          : role,
      ),
      coverage: built.coverage.concat(fixture.coverage.filter((e) => e.query !== "role-settings")),
    };
  };

  test("does not hide a sibling setting that names the exposed schemas", () => {
    const report = analyze(withSettings([`${SETTING}=api`, "app.other=x"], false), pack);
    expect(report.exposed_schemas).toEqual({ values: ["api"], source: "setting" });
    const capped = analyze(withSettings([`${SETTING}=api`], true), pack);
    expect(capped.exposed_schemas).toEqual({ values: ["api"], source: "setting" });
    expect(capped.coverage.find((e) => e.query === "role-settings")?.status).toBe("limit-exceeded");
  });
});
