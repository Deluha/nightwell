// The objects recognised as a shim's, and whether a subject or a grant is one of them.
import { columnGrantRelation, type Subject } from "../model/finding.ts";
import type { CatalogSnapshot } from "../model/snapshot.ts";

/** The names of the recognised objects, as the snapshot's lists write them. */
export interface ShimObjects {
  schemas: ReadonlySet<string>;
  roles: ReadonlySet<string>;
  /** `schema.name`. */
  tables: ReadonlySet<string>;
  /** `schema.name(arguments)`, with the arguments both as the index and as the routine list write them. */
  functions: ReadonlySet<string>;
}

const RELATION_PARTS: ReadonlySet<string> = new Set(["column", "column-default", "constraint"]);

/** Whether a subject is a recognised object or a part of a recognised table. */
export function isShimObject(objects: ShimObjects, subject: Subject): boolean {
  const { kind, schema, name, signature, parent } = subject;
  if (kind === "schema") return objects.schemas.has(name);
  if (kind === "function") return objects.functions.has(`${schema}.${name}(${signature ?? ""})`);
  if (RELATION_PARTS.has(kind)) return objects.tables.has(parent ?? "");
  return kind === "table" && objects.tables.has(`${schema}.${name}`);
}

/**
 * `schema.name` of each relation whose own name holds a dot: a grant on a column of one reads like a
 * grant on a column of a relation named by the part before the dot.
 */
export function dottedRelations({ relations }: CatalogSnapshot): string[] {
  return relations
    .filter(({ name }) => name.includes("."))
    .map(({ schema, name }) => `${schema}.${name}`);
}

/** Whether a grant is on a recognised object; `dotted` is `dottedRelations` of the same snapshot. */
export function isShimGrant(
  objects: ShimObjects,
  grant: CatalogSnapshot["grants"][number],
  dotted: readonly string[],
): boolean {
  switch (grant.on) {
    case "schema":
      return objects.schemas.has(grant.name);
    case "function":
      return objects.functions.has(`${grant.schema}.${grant.name}(${grant.signature ?? ""})`);
    case "table":
      return objects.tables.has(`${grant.schema}.${grant.name}`);
    case "column": {
      const table = `${grant.schema}.${columnGrantRelation(grant.name)}`;
      const written = `${grant.schema}.${grant.name}`;
      // A relation with a longer name that fits is the one granted on.
      const longer = dotted.some(
        (one) => one.length > table.length && written.startsWith(`${one}.`),
      );
      return !longer && objects.tables.has(table);
    }
    default:
      return false;
  }
}
