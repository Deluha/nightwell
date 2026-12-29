// Small snapshots with a user table, for the tests of selection and of the files written from it.
import { loadRulePack } from "../../src/engine/pack.ts";
import type { CatalogSnapshot, ObjectRef } from "../../src/model/snapshot.ts";
import { emptySnapshot, relation, toks } from "../engine/build.ts";

export const MANAGED = loadRulePack().manifest.platform.managed_schemas;

const ref = (
  kind: ObjectRef["kind"],
  schema: string | null,
  name: string,
  parent: string | null = null,
): ObjectRef => ({
  kind,
  schema,
  name,
  signature: kind === "function" ? "" : null,
  parent,
});

export const toFunction = (schema: string, name: string): ObjectRef =>
  ref("function", schema, name);
export const toTable = (schema: string, name: string): ObjectRef => ref("table", schema, name);
export const toUserColumn = (name: string): ObjectRef => ref("column", "auth", name, "auth.users");

/** A dependency of a view of the given schema on the target. */
export const dependency = (to: ObjectRef, schema = "public") => ({
  from: ref("view", schema, "v"),
  to,
});

/** A foreign key of `public.<table>` to the user table, its definition in the tokens of `toks`. */
export function foreignKey(
  name: string,
  definition: string,
  extra: Partial<CatalogSnapshot["constraints"][number]> = {},
): CatalogSnapshot["constraints"][number] {
  return {
    schema: "public",
    table: "t",
    name,
    kind: "foreign-key",
    definition: toks(definition),
    references: { schema: "auth", table: "users" },
    ...extra,
  };
}

/** The definition of a key on `public.t` that references the given columns of the user table. */
export const referencing = (...columns: string[]): string =>
  `K:foreign K:key ( c ) K:references auth . users ( ${columns.join(" , ")} )`;

export function userTable(columns: Record<string, string>) {
  return relation("auth", "users", {
    columns: Object.entries(columns).map(([name, type]) => ({
      name,
      type,
      default: null,
      generated: null,
    })),
  });
}

export function snapshotWith(extra: Partial<CatalogSnapshot> = {}): CatalogSnapshot {
  const snapshot = emptySnapshot();
  snapshot.header.created_at = "2026-12-02T10:00:00.000Z";
  snapshot.coverage = [{ query: "q", status: "complete", rows: 0, detail: null }];
  return { ...snapshot, ...extra };
}

/**
 * How many times as long `large` takes as `small`, on inputs 16 times apart: linear code gives about 16
 * and quadratic code about 256, so a limit of 64 is four times away from both and load decides neither.
 * The warm-up keeps compilation out of the small run; the rounds interleave the two, so that a busy
 * spell slows both, and the best of each is compared.
 */
export function growth(small: () => void, large: () => void): number {
  const time = (run: () => void): number => {
    const started = performance.now();
    run();
    return performance.now() - started;
  };
  small();
  const rounds = [1, 2, 3, 4, 5].map(() => [time(small), time(large)] as const);
  return Math.min(...rounds.map(([, one]) => one)) / Math.min(...rounds.map(([one]) => one));
}
