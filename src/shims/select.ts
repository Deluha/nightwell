// Which shims one database needs, and what their scripts are generated from. Every platform name comes
// from the shim index; the snapshot is hostile input, so what a script cannot take is left out and named.
import { valueMatches } from "../engine/match.ts";
import { compareText } from "../model/canonical.ts";
import type { InventoryState } from "../model/enumerations.ts";
import {
  defaultPrivilegeSubject,
  RELATION_SUBJECT_KINDS,
  splitParent,
  subjectKey,
  type Finding,
  type Subject,
} from "../model/finding.ts";
import type { PlatformInventory } from "../model/inventory.ts";
import type { AuditReport } from "../model/report.ts";
import type { Matcher, RulePack, ValueSpec } from "../model/rule.ts";
import type { Shim, ShimBecause, ShimOmissions } from "../model/shim.ts";
import type { CatalogSnapshot, ObjectRef, Token } from "../model/snapshot.ts";
import { isName, isPunctuation, nameOf } from "../model/tokens.ts";
import { emitShim, MAX_KEY_COLUMNS, usableColumn, type ShimInputs } from "./emit.ts";
import type { ShimSet } from "./load.ts";
import { builtInType, byName, sameSignature } from "./sql.ts";

/** Nightwell's own ids: the shim whose table is filled from the scan, and the one that checks a setup. */
const USER_TABLE_SHIM = "auth-users";
const SELF_CHECK_SHIM = "self-check";
/** The rule whose matcher lists the platform's own roles. */
const PLATFORM_ROLE_RULE = "db.roles.grant-to-platform-role";
/** Names of PostgreSQL itself, which an inventory lists and which are not the platform's. */
const POSTGRESQL_ROLES: ReadonlySet<string> = new Set(["public", "postgres"]);

const RELATION_KINDS: ReadonlySet<string> = new Set(Object.values(RELATION_SUBJECT_KINDS));
const POLICY_TABLE_KINDS: ReadonlySet<string> = new Set(["table", "partitioned-table"]);

export interface SelectOptions {
  /** The services on the target allow no role that bypasses row security. */
  noBypassRole: boolean;
  /** The schemas of the platform, as the rule pack lists them. */
  managedSchemas: readonly string[];
}

export interface Selection {
  /** In apply order. */
  selected: { id: string; because: ShimBecause }[];
  inputs: ShimInputs;
  omitted: ShimOmissions;
  /** Keys of managed schemas to the user table that no inventory could tell from the platform's. */
  unassessedKeys: number;
}

interface UserTable {
  userColumns: ShimInputs["userColumns"];
  userKeys: ShimInputs["userKeys"];
  omitted: ShimOmissions;
  /** The subject keys of the foreign keys whose referenced columns are unique in the stand-in. */
  covered: ReadonlySet<string>;
  unassessedKeys: number;
}

/**
 * The columns a foreign key's definition references in the given table; `primary` when it gives no
 * list. Null when the definition does not read that way.
 */
function referencedColumns(
  tokens: readonly Token[],
  table: string,
  primary: string[],
): string[] | null {
  let at = tokens.findIndex(({ t, v }) => t === "keyword" && v.toLowerCase() === "references") + 1;
  if (at === 0) return null;
  const parts: string[] = [];
  for (;;) {
    const token = tokens[at];
    if (!isName(token)) return null;
    parts.push(nameOf(token));
    at += 1;
    if (!isPunctuation(tokens[at], ".")) break;
    at += 1;
  }
  // The collector reads definitions with only `pg_catalog` on the search path, so the name is qualified.
  if (parts.join(".") !== table) return null;
  if (!isPunctuation(tokens[at], "(")) return primary;
  const columns: string[] = [];
  for (;;) {
    const token = tokens[at + 1];
    if (!isName(token)) return null;
    columns.push(nameOf(token));
    at += 2;
    if (isPunctuation(tokens[at], ")")) return columns;
    if (!isPunctuation(tokens[at], ",")) return null;
  }
}

/** The subject key of the finding on a constraint. */
function constraintKey({
  schema,
  table,
  name,
}: Pick<CatalogSnapshot["constraints"][number], "schema" | "table" | "name">): string {
  return subjectKey({
    kind: "constraint",
    schema,
    name,
    signature: null,
    parent: `${schema}.${table}`,
  });
}

/** The qualified name of the table the user-table shim creates, or null when the set has none. */
function userTableName({ shims }: ShimSet): string | null {
  const shim = shims.find(({ id }) => id === USER_TABLE_SHIM);
  return shim?.objects.find(({ kind }) => kind === "table")?.name ?? null;
}

function userTable(
  set: ShimSet,
  snapshot: CatalogSnapshot,
  managed: ReadonlySet<string>,
  findings: readonly Finding[],
  inventory: InventoryState,
): UserTable {
  let unassessedKeys = 0;
  const omitted: ShimOmissions = { columns: [], keys: [] };
  const userColumns: UserTable["userColumns"] = [];
  const userKeys: string[][] = [];
  const covered = new Set<string>();
  const table = userTableName(set);
  if (table === null) return { userColumns, userKeys, omitted, covered, unassessedKeys };

  const types = new Map(
    snapshot.relations
      .filter(({ schema, name }) => `${schema}.${name}` === table)
      .flatMap(({ columns }) => columns.map(({ name, type }) => [name, type] as const)),
  );
  const depended = new Set(
    snapshot.dependencies
      .filter(({ from }) => !managed.has(from.schema ?? ""))
      .filter(({ to }) => to.kind === "column" && to.parent === table)
      .map(({ to }) => to.name),
  );
  for (const name of [...depended].toSorted(compareText)) {
    const type = types.get(name);
    if (!usableColumn(name)) {
      omitted.columns.push({ name, type: type ?? null, reason: "name-not-usable" });
    } else if (type === undefined) {
      // The stand-in's `id` is written whether or not the scan recorded it.
      if (name !== "id") {
        omitted.columns.push({ name, type: null, reason: "type-not-recorded" });
      }
    } else {
      userColumns.push({ name, type });
      if (name !== "id" && builtInType(type) === null) {
        omitted.columns.push({ name, type, reason: "type-not-built-in" });
      }
    }
  }

  const read: { schema: string; table: string; constraint: string; columns: string[] }[] = [];
  // The analysis reports a foreign key of a managed schema for a table the platform inventory does not
  // list: the user's, or under an inventory that differs perhaps the platform's. With no inventory it
  // reports none, so those keys are only counted.
  const reported = new Set(findings.map(({ subject }) => subjectKey(subject)));
  for (const constraint of snapshot.constraints) {
    const { schema, references } = constraint;
    if (constraint.kind !== "foreign-key") continue;
    if (references === null || `${references.schema}.${references.table}` !== table) continue;
    if (managed.has(schema) && !reported.has(constraintKey(constraint))) {
      if (inventory === "none") unassessedKeys += 1;
      continue;
    }
    const at = { schema, table: constraint.table, constraint: constraint.name };
    const columns = referencedColumns(constraint.definition.tokens, table, ["id"]);
    if (managed.has(schema)) {
      omitted.keys.push({ ...at, columns: columns ?? [], reason: "managed-schema" });
    } else if (columns === null) {
      omitted.keys.push({ ...at, columns: [], reason: "definition-not-read" });
    } else if (!columns.every(usableColumn) || new Set(columns).size < columns.length) {
      omitted.keys.push({ ...at, columns, reason: "name-not-usable" });
    } else {
      userKeys.push(columns);
      read.push({ ...at, columns });
    }
  }

  // The emitter alone says which sets of columns get a constraint.
  const emitted = emitShim(set, USER_TABLE_SHIM, { userColumns, userKeys, policyTables: [] });
  const setOf = (columns: readonly string[]): string =>
    JSON.stringify(columns.toSorted(compareText));
  const without = new Set(emitted.omitted.keys.map(setOf));
  for (const key of read) {
    if (without.has(setOf(key.columns))) {
      const reason =
        key.columns.length > MAX_KEY_COLUMNS ? "too-many-columns" : "column-not-covered";
      omitted.keys.push({ ...key, reason });
    } else {
      covered.add(constraintKey({ ...key, name: key.constraint }));
    }
  }
  return { userColumns, userKeys, omitted, covered, unassessedKeys };
}

/** For each rule, the shim that answers it; a variant stands for its original. */
function answering({ shims }: ShimSet): Map<string, string> {
  return new Map(
    shims
      .filter(({ variant_of }) => variant_of === null)
      .flatMap(({ id, answers }) => answers.map((rule) => [rule, id] as const)),
  );
}

function namedRoles(matcher: Matcher): ValueSpec[] {
  if ("names-role" in matcher) return [matcher["names-role"]];
  const inner = "all" in matcher ? matcher.all : "any" in matcher ? matcher.any : [];
  return inner.flatMap(namedRoles);
}

/** Every role an inventory names, as a grantee or as the grantor of default privileges. */
function inventoryRoles(inventory: PlatformInventory | null): string[] {
  if (inventory === null) return [];
  const named = inventory.objects.flatMap(({ kind, parent }) => {
    if (kind !== "grant" && kind !== "default-privilege") return [];
    const [first, grantee] = splitParent(parent ?? "", kind) ?? [];
    return kind === "grant" ? [grantee] : [first, grantee];
  });
  return [...inventory.database_grants.map(({ grantee }) => grantee), ...named].filter(
    (role) => role !== undefined,
  );
}

/**
 * The subject keys of the policies and default privileges that need a role of the platform, one the
 * rule or the inventory names: no shim creates it, so what is written for them does not load.
 */
function needingPlatformRole(
  set: ShimSet,
  snapshot: CatalogSnapshot,
  { rules }: RulePack,
  inventory: PlatformInventory | null,
): Set<string> {
  const specs = rules
    .filter(({ id }) => id === PLATFORM_ROLE_RULE)
    .flatMap(({ match }) => namedRoles(match));
  const listed = new Set(inventoryRoles(inventory));
  const created = new Set(
    set.shims.flatMap(({ objects }) =>
      objects.filter(({ kind }) => kind === "role").map(({ name }) => name),
    ),
  );
  const isPlatformRole = (role: string): boolean =>
    !created.has(role) &&
    !POSTGRESQL_ROLES.has(role) &&
    (listed.has(role) || specs.some((spec) => valueMatches(spec, role)));
  const policies = snapshot.policies
    .filter(({ roles }) => roles.some(isPlatformRole))
    .map(({ schema, table, name }) =>
      subjectKey({
        kind: "policy",
        schema,
        name,
        signature: null,
        parent: `${schema}.${table}`,
      }),
    );
  const defaults = snapshot.default_privileges
    .filter(({ role }) => isPlatformRole(role))
    .map((entry) => subjectKey(defaultPrivilegeSubject(entry)));
  return new Set([...policies, ...defaults]);
}

/**
 * Whether a subject has a recorded dependency on an object of a managed schema that no
 * shim creates. In a schema that a shim creates empty, the objects are an extension's to create: only
 * one the snapshot records as belonging to no extension counts there. A type is recorded nowhere. A
 * function is matched by its argument types: a dependency has them alone, a subject may name them.
 */
function needingMissingObject(
  { shims }: ShimSet,
  snapshot: CatalogSnapshot,
  managed: ReadonlySet<string>,
): (subject: Subject) => boolean {
  const objects = shims.flatMap((shim) => shim.objects);
  const listed = new Set(objects.map(({ kind, name }) => `${kind} ${name}`));
  const empty = new Set(
    objects
      .filter(
        ({ kind, name }) =>
          kind === "schema" && objects.every((one) => !one.name.startsWith(`${name}.`)),
      )
      .map(({ name }) => name),
  );
  const own = [
    ...snapshot.relations.map((one) => ({ ...one, target: `table ${one.schema}.${one.name}` })),
    ...snapshot.routines.map((one) => ({
      ...one,
      target: `function ${one.schema}.${one.name}(${one.signature})`,
    })),
  ]
    .filter(({ extension }) => extension === null)
    .map(({ target }) => target);
  const listedAt = byName(listed);
  const ownAt = byName(own);
  const missing = ({ to }: CatalogSnapshot["dependencies"][number]): boolean => {
    const schema = (to.kind === "schema" ? to.name : to.schema) ?? "";
    const target = targetOf(to);
    if (!managed.has(schema) || listedAt(target).some((one) => sameSignature(target, one))) {
      return false;
    }
    return !empty.has(schema) || ownAt(target).some((one) => sameSignature(one, target));
  };
  const dependent = snapshot.dependencies.filter(missing).map(({ from }) => from);
  const keys = new Set(dependent.filter(({ kind }) => kind !== "function").map(subjectKey));
  const functionsAt = byName(dependent.filter(({ kind }) => kind === "function").map(targetOf));
  return (subject) => {
    if (subject.kind !== "function") return keys.has(subjectKey(subject));
    const written = targetOf(subject);
    return functionsAt(written).some((types) => sameSignature(written, types));
  };
}

/** The schema a subject stands in; a grant on a schema stands in the schema itself. */
function schemaOf({ kind, schema, name, parent }: Subject): string | null {
  return kind === "grant" && splitParent(parent ?? "", kind)?.[0] === "schema" ? name : schema;
}

/**
 * The findings, each database finding naming the shim that answers it where the shims provide what its
 * object needs: not on an object of a managed schema, nor on one that needs a role of the platform or,
 * by a recorded dependency, an object of a managed schema that no shim creates. A finding on a foreign
 * key to the user table names the shim only when the stand-in gets that key.
 */
export function markShims(
  set: ShimSet,
  snapshot: CatalogSnapshot,
  findings: readonly Finding[],
  pack: RulePack,
  inventory: PlatformInventory | null,
): Finding[] {
  const shimOf = answering(set);
  const managed = new Set(pack.manifest.platform.managed_schemas);
  // What is covered does not depend on the state: it only decides what is counted as not assessed.
  const { covered } = userTable(set, snapshot, managed, findings, "matched");
  const needingRole = needingPlatformRole(set, snapshot, pack, inventory);
  const needingObject = needingMissingObject(set, snapshot, managed);
  return findings.map((finding) => {
    const shim = shimOf.get(finding.rule_id);
    if (shim === undefined || finding.location.input !== "database") return finding;
    const key = subjectKey(finding.subject);
    if (managed.has(schemaOf(finding.subject) ?? "")) return finding;
    if (needingRole.has(key) || needingObject(finding.subject)) return finding;
    if (shim === USER_TABLE_SHIM && !covered.has(key)) return finding;
    return { ...finding, shim };
  });
}

/** A dependency's target in the form the index names objects; a column counts as its table. */
function targetOf({ kind, schema, name, signature, parent }: ObjectRef): string {
  if (kind === "column") return `table ${parent}`;
  if (kind === "schema") return `schema ${name}`;
  if (kind === "function") return `function ${schema}.${name}(${signature ?? ""})`;
  return `${RELATION_KINDS.has(kind) ? "table" : kind} ${schema}.${name}`;
}

function dependenciesServed(
  { shims }: ShimSet,
  snapshot: CatalogSnapshot,
  managed: ReadonlySet<string>,
): (shim: Shim) => number {
  const listedAt = byName(
    shims.flatMap(({ objects }) => objects.map(({ kind, name }) => `${kind} ${name}`)),
  );
  const targets = snapshot.dependencies
    .filter(({ from }) => !managed.has(from.schema ?? ""))
    .map(({ to }) => ({ schema: to.schema, target: targetOf(to) }));
  return ({ objects }) => {
    const own = new Set(objects.map(({ kind, name }) => `${kind} ${name}`));
    const ownAt = byName(own);
    const among = (names: readonly string[], target: string): boolean =>
      names.some((one) => sameSignature(target, one));
    return targets.filter(
      ({ schema, target }) =>
        among(ownAt(target), target) ||
        (!among(listedAt(target), target) && own.has(`schema ${schema}`)),
    ).length;
  };
}

/** The user's tables with row security, with or without a policy: a bypass role read them all. */
function policyTables(
  snapshot: CatalogSnapshot,
  managed: ReadonlySet<string>,
): ShimInputs["policyTables"] {
  return snapshot.relations
    .filter(
      ({ schema, kind, rls_enabled, extension }) =>
        rls_enabled && extension === null && POLICY_TABLE_KINDS.has(kind) && !managed.has(schema),
    )
    .map(({ schema, name }) => ({ schema, name }));
}

/**
 * The shims the findings and the recorded dependencies ask for, with what they require. A suppressed
 * finding selects like any other: a suppression changes a report, not what the SQL needs.
 */
export function selectShims(
  set: ShimSet,
  snapshot: CatalogSnapshot,
  report: Pick<AuditReport, "findings" | "platform">,
  options: SelectOptions,
): Selection {
  const { shims } = set;
  const managed = new Set(options.managedSchemas);
  const tables = policyTables(snapshot, managed);
  const byId = new Map(shims.map((shim) => [shim.id, shim]));
  const variants = new Map<string, string>();
  if (options.noBypassRole) {
    for (const { id, variant_of } of shims) {
      if (variant_of !== null && !variants.has(variant_of)) variants.set(variant_of, id);
    }
  }
  const chosen = (id: string): string => variants.get(id) ?? id;

  // What only a variant leads to: the variants themselves and what requires one.
  const ofVariants = new Set<string>();
  for (const { id, variant_of, requires } of shims) {
    if (variant_of !== null || requires.some((one) => ofVariants.has(one))) ofVariants.add(id);
  }

  const selected = new Map<string, ShimBecause>();
  const select = (id: string): ShimBecause => {
    const held = selected.get(id);
    if (held !== undefined) return held;
    const because: ShimBecause = { rules: [], dependencies: 0, required_by: [] };
    selected.set(id, because);
    for (const required of byId.get(id)?.requires ?? []) {
      select(chosen(required)).required_by.push(id);
    }
    return because;
  };

  const fired = new Set(report.findings.map(({ rule_id }) => rule_id));
  const served = dependenciesServed(set, snapshot, managed);
  for (const shim of shims) {
    if (ofVariants.has(shim.id)) continue;
    const rules = [...shim.answers, ...(shim.asked_by ?? [])]
      .filter((rule) => fired.has(rule))
      .toSorted(compareText);
    const dependencies = served(shim);
    if (rules.length === 0 && dependencies === 0) continue;
    Object.assign(select(chosen(shim.id)), { rules, dependencies });
  }
  for (const { id, stage, requires, objects } of shims) {
    // A shim without objects is written once for each table: with no table there is nothing to write.
    if (stage !== "after-schema" || (objects.length === 0 && tables.length === 0)) continue;
    if (requires.some((one) => ofVariants.has(one) && selected.has(one))) select(id);
  }
  if (selected.size > 0 && byId.has(SELF_CHECK_SHIM)) select(SELF_CHECK_SHIM);

  const inventory = report.platform?.inventory ?? "none";
  const { userColumns, userKeys, omitted, unassessedKeys } = userTable(
    set,
    snapshot,
    managed,
    report.findings,
    inventory,
  );
  return {
    selected: shims.flatMap(({ id }) => {
      const because = selected.get(id);
      if (because === undefined) return [];
      because.required_by.sort(compareText);
      return [{ id, because }];
    }),
    inputs: { userColumns, userKeys, policyTables: tables },
    omitted: selected.has(USER_TABLE_SHIM) ? omitted : { columns: [], keys: [] },
    unassessedKeys,
  };
}
