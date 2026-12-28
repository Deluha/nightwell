// Live: needs Docker; run with NIGHTWELL_LIVE=1. Applies the shims the fixture selects to one
// throwaway stock PostgreSQL 17 container, then collects and audits it as a target.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { analyze, collectSnapshot, loadRulePack, type AuditReport } from "../../src/index.ts";
import { emitShim } from "../../src/shims/emit.ts";
import { loadShims } from "../../src/shims/load.ts";
import { selectShims } from "../../src/shims/select.ts";
import { SNAPSHOT_PATH } from "../snapshots/paths.ts";
import { PSQL, ok, run, startStock, stockImage } from "../fixture/stock.ts";

const LIVE = process.env["NIGHTWELL_LIVE"] === "1";

const SCHEMA = `create table public.notes (id int primary key, owner uuid default auth.uid());
alter table public.notes enable row level security;
create policy own on public.notes for select to authenticated using (owner = auth.uid());
grant select on public.notes to authenticated;
create function public.who() returns uuid language plpgsql as 'begin return auth.uid(); end';
`;
const DROP = `drop table public.notes;
drop function public.who();
`;

describe.skipIf(!LIVE)("auditing a target that carries the shims", { timeout: 120_000 }, () => {
  const container = `nightwell_shims_${randomBytes(8).toString("hex")}`;
  const set = loadShims();
  const pack = loadRulePack();
  let connectionString = "";
  let chosen: string[] = [];

  const apply = (sql: string): Promise<string> =>
    ok("docker", ["exec", "-i", container, ...PSQL, "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"], sql);

  const audit = async (): Promise<AuditReport> =>
    analyze(await collectSnapshot({ connectionString }), pack);

  beforeAll(async () => {
    connectionString = await startStock(container, await stockImage(), true);
    const fixture: unknown = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
    const snapshot = fixture as Parameters<typeof selectShims>[1];
    const selection = selectShims(set, snapshot, analyze(snapshot, pack), {
      noBypassRole: false,
      managedSchemas: pack.manifest.platform.managed_schemas,
    });
    chosen = selection.selected.map(({ id }) => id);
    const inputs = { ...selection.inputs, policyTables: [{ schema: "public", name: "notes" }] };
    const stage = (id: string) => set.shims.find((shim) => shim.id === id)?.stage;
    const scripts = (after: boolean) =>
      chosen
        .filter((id) => (stage(id) === "after-schema") === after)
        .map((id) => emitShim(set, id, inputs).apply);
    for (const script of scripts(false)) await apply(script);
    await apply(SCHEMA);
    for (const script of scripts(true)) await apply(script);
  }, 600_000);

  afterAll(async () => {
    await run("docker", ["rm", "-f", "-v", container]);
  }, 60_000);

  test("recognises the shims, reports none of their objects and lists what depends on them", async () => {
    const report = await audit();
    expect(report.platform?.deployment).toBe("not-supabase");
    const installed = report.installed_shims ?? [];
    const indexed = set.shims.filter(
      ({ id, objects }) => chosen.includes(id) && objects.length > 0,
    );
    expect(installed.map(({ id }) => id).toSorted()).toEqual(
      indexed.map(({ id }) => id).toSorted(),
    );
    // Every user object here is in schema public, so a finding in a shim's schema is on a shim object.
    const owned = new Set(
      indexed.flatMap(({ objects }) =>
        objects.flatMap(({ kind, name }) => (kind === "schema" ? [name] : [])),
      ),
    );
    const onShim = report.findings.filter(({ subject }) =>
      owned.has(subject.schema ?? subject.name),
    );
    expect(owned.size).toBeGreaterThan(0);
    expect(onShim).toEqual([]);
    const dependents = installed.flatMap((shim) => shim.dependents.map(({ name }) => name));
    expect(dependents).toEqual(expect.arrayContaining(["notes", "who"]));
    expect(installed.filter(({ state }) => state === "in-use").length).toBeGreaterThan(0);
  });

  test("states every shim removable once the dependents are gone", async () => {
    await apply(DROP);
    const report = await audit();
    expect(report.platform?.deployment).toBe("not-supabase");
    expect(report.findings).toEqual([]);
    const installed = report.installed_shims ?? [];
    expect(installed.length).toBeGreaterThan(0);
    expect(installed.map(({ state, dependents }) => ({ state, dependents }))).toEqual(
      installed.map(() => ({ state: "removable", dependents: [] })),
    );
  });
});
