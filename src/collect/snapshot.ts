import type { SubjectKind, TlsState } from "../model/enumerations.ts";
import type {
  CatalogSnapshot,
  CoverageEntry,
  Expression,
  ObjectRef,
  RolePosture,
  RoutineRef,
} from "../model/snapshot.ts";
import { canonicalBytes, canonicalJson, compareText } from "../model/canonical.ts";
import { SHIM_MARKER_PATTERN } from "../model/shim.ts";
import { foldIdentifier, lex } from "./lexer.ts";
import { lengthBucket, type Redactor } from "./redact.ts";
import type { Row } from "./connection.ts";

// Turns the rows of the collector's queries into the canonical snapshot: redacted, free of object
// identifiers, partitions rolled up to their root, every array in a total order.

export type RowsByQuery = Readonly<Partial<Record<string, readonly Row[]>>>;

export interface SnapshotOptions {
  toolVersion: string;
  label: string | null;
  serverVersionNum: number;
  /** ISO time; the only volatile field. */
  createdAt: string;
  tls: TlsState;
  platformHost: boolean;
  connectingRole: RolePosture;
  coverage: readonly CoverageEntry[];
  redactor: Redactor;
}

type Relation = CatalogSnapshot["relations"][number];
type Column = Relation["columns"][number];

const RELATION_KINDS = {
  r: "table",
  p: "partitioned-table",
  v: "view",
  m: "materialized-view",
  f: "foreign-table",
  S: "sequence",
} as const;
const REPLICA_IDENTITIES = { d: "default", n: "nothing", f: "full", i: "index" } as const;
const CONSTRAINT_KINDS = {
  c: "check",
  f: "foreign-key",
  p: "primary-key",
  u: "unique",
  x: "exclusion",
  n: "not-null",
  t: "trigger",
} as const;
const POLICY_COMMANDS = { "*": "all", r: "select", a: "insert", w: "update", d: "delete" } as const;
const ROUTINE_KINDS = { f: "function", p: "procedure", a: "aggregate", w: "window" } as const;
const DEFAULT_PRIVILEGE_TYPES = {
  r: "table",
  S: "sequence",
  f: "function",
  T: "type",
  n: "schema",
} as const;

const text = (row: Row, key: string): string => {
  const value = row[key];
  return typeof value === "string" ? value : "";
};
const textOrNull = (row: Row, key: string): string | null => {
  const value = row[key];
  return typeof value === "string" ? value : null;
};
/** A migration identifier is kept only when it is short and plain; anything else reads as none (R9, R10). */
const MIGRATION_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const migrationId = (row: Row | undefined, key: string): string | null => {
  const value = row === undefined ? null : textOrNull(row, key);
  return value !== null && MIGRATION_ID.test(value) ? value : null;
};
const flag = (row: Row, key: string): boolean => row[key] === true;
const list = (row: Row, key: string): string[] => {
  const value = row[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
};
const lookup = <V>(table: Readonly<Record<string, V>>, letter: string): V | undefined =>
  Object.hasOwn(table, letter) ? table[letter] : undefined;

function compareKeys(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareText(a[i] ?? "", b[i] ?? "");
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

/** Sorts by the identity key, then by the whole item, which makes the order total. */
function sorted<T>(items: readonly T[], key: (item: T) => readonly (string | null)[]): T[] {
  return items
    .map((item) => ({
      item,
      key: [...key(item).map((part) => part ?? ""), JSON.stringify(item)],
    }))
    .sort((a, b) => compareKeys(a.key, b.key))
    .map((entry) => entry.item);
}

function unique<T>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A relation's identity: a pair, not a dotted name, because `public."a.b"` and `"public.a".b` differ. */
const relationKey = (schema: string, name: string): string => JSON.stringify([schema, name]);

type RelationName = readonly [schema: string, name: string];

/** The parts of a dotted identity such as `public."My Table".col`, unquoted. */
function nameParts(identity: string): { parts: string[]; end: number } {
  const parts: string[] = [];
  let end = 0;
  let expectName = true;
  for (const t of lex(identity).tokens) {
    const raw = identity.slice(t.start, t.end);
    if (expectName && (t.kind === "identifier" || t.kind === "keyword")) {
      parts.push(foldIdentifier(raw));
    } else if (expectName && t.kind === "quoted-identifier") {
      parts.push(
        raw.slice(1, raw.endsWith('"') && raw.length > 1 ? -1 : undefined).replaceAll('""', '"'),
      );
    } else if (!expectName && raw === ".") {
      expectName = true;
      continue;
    } else {
      break;
    }
    expectName = false;
    end = t.end;
  }
  return { parts, end };
}

function ref(
  kind: SubjectKind,
  schema: string | null,
  name: string,
  parent: string | null = null,
  signature: string | null = null,
): ObjectRef {
  return { kind, schema, name, signature, parent };
}

const OBJECT_TYPES: Readonly<Record<string, SubjectKind>> = {
  table: "table",
  view: "view",
  "materialized view": "materialized-view",
  "foreign table": "foreign-table",
  index: "index",
  schema: "schema",
  extension: "extension",
  publication: "publication",
  role: "role",
  "event trigger": "event-trigger",
  type: "type",
};

interface Identified {
  object: ObjectRef;
  /** The relation the object is, or belongs to; null for an object that is neither. */
  relation: RelationName | null;
}

/** The object a `pg_identify_object` row names, or null for a kind the snapshot has no word for. */
function identify(
  type: string,
  identity: string,
  viewKinds: ReadonlyMap<string, SubjectKind>,
): Identified | null {
  const found = (object: ObjectRef, relation: RelationName | null): Identified => ({
    object,
    relation,
  });
  const { parts, end } = nameParts(identity);
  const relation = (count: number): [string, string] | null =>
    parts.length === count ? [parts[0] ?? "", parts[1] ?? ""] : null;
  switch (type) {
    case "function":
    case "procedure":
    case "aggregate": {
      const open = identity.indexOf("(", end);
      if (parts.length !== 2 || open < 0 || !identity.endsWith(")")) return null;
      return found(
        ref("function", parts[0] ?? "", parts[1] ?? "", null, identity.slice(open + 1, -1)),
        null,
      );
    }
    case "table column": {
      if (parts.length !== 3) return null;
      const table: RelationName = [parts[0] ?? "", parts[1] ?? ""];
      return found(ref("column", table[0], parts[2] ?? "", table.join(".")), table);
    }
    case "default value": {
      // The identity reads `for schema.table.column`.
      const inner = nameParts(identity.replace(/^for /, ""));
      if (!identity.startsWith("for ") || inner.parts.length !== 3) return null;
      const table: RelationName = [inner.parts[0] ?? "", inner.parts[1] ?? ""];
      return found(ref("column-default", table[0], inner.parts[2] ?? "", table.join(".")), table);
    }
    case "policy":
    case "trigger":
    case "table constraint": {
      // The identity reads `name on schema.table`.
      const on = /^(.*) on (.*)$/s.exec(identity);
      if (on?.[1] === undefined || on[2] === undefined) return null;
      const own = nameParts(on[1]).parts;
      const table = nameParts(on[2]).parts;
      if (own.length !== 1 || table.length !== 2) return null;
      const kind = type === "table constraint" ? "constraint" : type;
      const relation: RelationName = [table[0] ?? "", table[1] ?? ""];
      return found(ref(kind, relation[0], own[0] ?? "", relation.join(".")), relation);
    }
    case "rule": {
      const on = /^.* on (.*)$/s.exec(identity);
      const view = nameParts(on?.[1] ?? "").parts;
      if (view.length !== 2) return null;
      const relation: RelationName = [view[0] ?? "", view[1] ?? ""];
      const kind = viewKinds.get(relationKey(...relation)) ?? "view";
      return found(ref(kind, relation[0], relation[1]), relation);
    }
    default: {
      const kind = OBJECT_TYPES[type];
      if (kind === undefined) return null;
      if (
        kind === "schema" ||
        kind === "extension" ||
        kind === "publication" ||
        kind === "role" ||
        kind === "event-trigger"
      ) {
        const own = relation(1) ?? (parts.length === 1 ? [parts[0] ?? "", ""] : null);
        return own === null ? null : found(ref(kind, null, own[0]), null);
      }
      const own = relation(2);
      if (own === null) return null;
      const isRelation = kind === "table" || kind === "view" || kind === "materialized-view";
      return found(ref(kind, own[0], own[1]), isRelation ? own : null);
    }
  }
}

const objectRef = (
  type: string,
  identity: string,
  viewKinds: ReadonlyMap<string, SubjectKind>,
): ObjectRef | null => identify(type, identity, viewKinds)?.object ?? null;

const SHIM_MARKER = new RegExp(SHIM_MARKER_PATTERN);

const DEPENDENCY_KINDS: ReadonlySet<SubjectKind> = new Set([
  "function",
  "table",
  "view",
  "materialized-view",
  "column",
  "column-default",
  "constraint",
  "policy",
  "trigger",
  "type",
]);

export function buildSnapshot(rows: RowsByQuery, options: SnapshotOptions): CatalogSnapshot {
  const { redactor } = options;
  const of = (query: string): readonly Row[] => rows[query] ?? [];
  const limited = new Map<string, number>();
  const expression = (query: string, source: string | null): Expression | null => {
    const before = redactor.exceeded;
    const result = redactor.expression(source);
    if (redactor.exceeded > before) limited.set(query, (limited.get(query) ?? 0) + 1);
    return result;
  };
  const required = (query: string, source: string | null): Expression =>
    expression(query, source) ?? { tokens: [] };
  // A field the query did not send because it passed the field cap: counted for the query's coverage entry, which
  // then reads limit-exceeded; the field itself arrives as null and is never read as real data.
  const capped = (query: string, row: Row): boolean => {
    const over = flag(row, "over_cap");
    if (over) limited.set(query, (limited.get(query) ?? 0) + 1);
    return over;
  };

  // Partitions: every relation row, its parent, and the root each partition rolls up to.
  const relationRows = of("relations");
  const byName = new Map(
    relationRows.map((row) => [relationKey(text(row, "schema_name"), text(row, "name")), row]),
  );
  const rootOf = (schema: string, name: string): { schema: string; name: string } => {
    let row = byName.get(relationKey(schema, name));
    const start = { schema, name };
    for (let depth = 0; row !== undefined && flag(row, "is_partition") && depth < 32; depth++) {
      const parentSchema = textOrNull(row, "parent_schema_name");
      const parentName = textOrNull(row, "parent_name");
      const next =
        parentSchema === null || parentName === null
          ? undefined
          : byName.get(relationKey(parentSchema, parentName));
      if (next === undefined) return start;
      row = next;
      start.schema = text(row, "schema_name");
      start.name = text(row, "name");
    }
    return row !== undefined && flag(row, "is_partition") ? { schema, name } : start;
  };
  const isRolledUp = (row: Row): boolean => {
    if (!flag(row, "is_partition")) return false;
    const root = rootOf(text(row, "schema_name"), text(row, "name"));
    return root.schema !== text(row, "schema_name") || root.name !== text(row, "name");
  };
  const partitionCounts = new Map<string, number>();
  for (const row of relationRows) {
    if (!isRolledUp(row)) continue;
    const root = rootOf(text(row, "schema_name"), text(row, "name"));
    const key = relationKey(root.schema, root.name);
    partitionCounts.set(key, (partitionCounts.get(key) ?? 0) + 1);
  }
  const viewKinds = new Map<string, SubjectKind>();
  for (const row of relationRows) {
    const kind = lookup(RELATION_KINDS, text(row, "kind"));
    if (kind === "view" || kind === "materialized-view") {
      viewKinds.set(relationKey(text(row, "schema_name"), text(row, "name")), kind);
    }
  }

  const tableOf = (row: Row, schemaKey: string, tableKey: string) => {
    const schema = text(row, schemaKey);
    const table = text(row, tableKey);
    const root = rootOf(schema, table);
    return { ...root, partition: root.schema !== schema || root.name !== table };
  };

  // Relations and their columns.
  const definitions = new Map(
    of("view-definitions").map((row): [string, string | null] => {
      capped("view-definitions", row);
      return [
        relationKey(text(row, "schema_name"), text(row, "name")),
        textOrNull(row, "definition"),
      ];
    }),
  );
  const columnRows = new Map<string, Column[]>();
  const allColumns = of("columns").map((row) => {
    const table = tableOf(row, "schema_name", "table_name");
    capped("columns", row);
    const source = expression("columns", textOrNull(row, "expression"));
    const generated = text(row, "generated") !== "";
    const item = {
      table: relationKey(table.schema, table.name),
      column: {
        name: text(row, "column_name"),
        type: text(row, "type"),
        default: generated ? null : source,
        generated: generated ? source : null,
      },
    };
    return { item, partition: table.partition };
  });
  for (const { table, column } of rollUpByTable(
    allColumns,
    (c) => c.table,
    (c) => JSON.stringify([c.column.type, c.column.default, c.column.generated]),
  )) {
    columnRows.set(table, [...(columnRows.get(table) ?? []), column]);
  }
  const relations: Relation[] = [];
  for (const row of relationRows) {
    const kind = lookup(RELATION_KINDS, text(row, "kind"));
    if (kind === undefined || isRolledUp(row)) continue;
    const key = relationKey(text(row, "schema_name"), text(row, "name"));
    relations.push({
      schema: text(row, "schema_name"),
      name: text(row, "name"),
      kind,
      owner: text(row, "owner"),
      rls_enabled: flag(row, "rls_enabled"),
      rls_forced: flag(row, "rls_forced"),
      replica_identity: lookup(REPLICA_IDENTITIES, text(row, "replica_identity")) ?? "default",
      extension: textOrNull(row, "extension"),
      partitions: partitionCounts.get(key) ?? 0,
      definition:
        kind === "view" || kind === "materialized-view"
          ? expression("view-definitions", definitions.get(key) ?? null)
          : null,
      columns: sorted(columnRows.get(key) ?? [], (column) => [column.name]),
    });
  }

  const constraints = rollUpByTable(
    of("constraints").flatMap((row) => {
      const kind = lookup(CONSTRAINT_KINDS, text(row, "kind"));
      if (kind === undefined) return [];
      const table = tableOf(row, "schema_name", "table_name");
      capped("constraints", row);
      const refSchema = textOrNull(row, "ref_schema_name");
      const refTable = textOrNull(row, "ref_table_name");
      const item = {
        schema: table.schema,
        table: table.name,
        name: text(row, "name"),
        kind,
        definition: required("constraints", textOrNull(row, "definition")),
        references:
          refSchema !== null && refTable !== null ? { schema: refSchema, table: refTable } : null,
      };
      return [{ item, partition: table.partition }];
    }),
    (c) => relationKey(c.schema, c.table),
    (c) => JSON.stringify([c.kind, c.definition, c.references]),
  );
  const policies = rollUpByTable(
    of("policies").flatMap((row) => {
      const command = lookup(POLICY_COMMANDS, text(row, "command"));
      if (command === undefined) return [];
      const table = tableOf(row, "schema_name", "table_name");
      capped("policies", row);
      const item = {
        schema: table.schema,
        table: table.name,
        name: text(row, "name"),
        command,
        permissive: flag(row, "permissive"),
        roles: list(row, "roles").sort(compareText),
        using: expression("policies", textOrNull(row, "using_expression")),
        with_check: expression("policies", textOrNull(row, "check_expression")),
      };
      return [{ item, partition: table.partition }];
    }),
    (p) => relationKey(p.schema, p.table),
    (p) => JSON.stringify([p.command, p.permissive, p.roles, p.using, p.with_check]),
  );
  const triggers = rollUpByTable(
    of("triggers").map((row) => {
      const table = tableOf(row, "schema_name", "table_name");
      capped("triggers", row);
      const item = {
        schema: table.schema,
        table: table.name,
        name: text(row, "name"),
        routine: routineRef(row),
        definition: required("triggers", textOrNull(row, "definition")),
        enabled: text(row, "enabled") !== "D",
      };
      return { item, partition: table.partition };
    }),
    (t) => relationKey(t.schema, t.table),
    (t) => JSON.stringify([t.routine, t.enabled]),
  );

  const routines = of("routines").flatMap((row) => {
    const kind = lookup(ROUTINE_KINDS, text(row, "kind"));
    if (kind === undefined) return [];
    const language = text(row, "language");
    capped("routines", row);
    return [
      {
        schema: text(row, "schema_name"),
        name: text(row, "name"),
        signature: text(row, "arguments"),
        kind,
        language,
        security_definer: flag(row, "security_definer"),
        owner: text(row, "owner"),
        search_path: redactor.searchPath(list(row, "settings")),
        result_type: text(row, "result"),
        body: bodyOf(row, language),
        extension: textOrNull(row, "extension"),
      },
    ];
  });
  function bodyOf(row: Row, language: string): Expression | null {
    const before = redactor.exceeded;
    // An empty source text on an over-cap row may stand beside a `sql_body` the query withheld.
    const source = textOrNull(row, "body");
    const body = redactor.routineBody(
      language,
      flag(row, "over_cap") && source === "" ? null : source,
      textOrNull(row, "sql_body"),
    );
    if (redactor.exceeded > before) limited.set("routines", (limited.get("routines") ?? 0) + 1);
    return body;
  }

  // Roles with their memberships and settings.
  const members = new Map<string, string[]>();
  for (const row of of("role-memberships")) {
    const member = text(row, "member_name");
    members.set(member, [...(members.get(member) ?? []), text(row, "role_name")]);
  }
  const settings = new Map<string, CatalogSnapshot["roles"][number]["settings"]>();
  const databaseSettings: CatalogSnapshot["database_settings"] = [];
  for (const row of of("role-settings")) {
    capped("role-settings", row);
    const role = textOrNull(row, "role_name");
    if (role === null) {
      databaseSettings.push(
        ...list(row, "settings").map((entry) => {
          const { name, value } = redactor.setting(entry);
          return { name, database: textOrNull(row, "database_name"), value };
        }),
      );
      continue;
    }
    const entries = list(row, "settings").map((entry) => {
      const { name, value } = redactor.setting(entry);
      return { name, database: textOrNull(row, "database_name"), value };
    });
    settings.set(role, [...(settings.get(role) ?? []), ...entries]);
  }
  const roles = of("roles").map((row) => {
    const name = text(row, "name");
    return {
      name,
      superuser: flag(row, "superuser"),
      bypass_rls: flag(row, "bypass_rls"),
      can_login: flag(row, "can_login"),
      member_of: [...new Set(members.get(name) ?? [])].sort(compareText),
      settings: sorted(settings.get(name) ?? [], (s) => [s.name, s.database]),
    };
  });

  const grants = unique([
    ...of("table-grants").map((row) => {
      const root = rootOf(text(row, "schema_name"), text(row, "name"));
      return grant(
        row,
        text(row, "on_kind") === "sequence" ? "sequence" : "table",
        root.schema,
        root.name,
        null,
      );
    }),
    ...of("column-grants").map((row) => {
      const root = rootOf(text(row, "schema_name"), text(row, "table_name"));
      return grant(row, "column", root.schema, `${root.name}.${text(row, "column_name")}`, null);
    }),
    ...of("function-grants").map((row) =>
      grant(row, "function", text(row, "schema_name"), text(row, "name"), text(row, "arguments")),
    ),
    ...of("schema-grants").map((row) => grant(row, "schema", null, text(row, "schema_name"), null)),
    ...of("database-grants").map((row) => grant(row, "database", null, text(row, "name"), null)),
  ]);

  const dependencies = unique(
    of("dependencies").flatMap((row) => {
      const from = identify(text(row, "from_type"), text(row, "from_identity"), viewKinds);
      const to = identify(text(row, "to_type"), text(row, "to_identity"), viewKinds);
      if (from === null || to === null) return [];
      if (!DEPENDENCY_KINDS.has(from.object.kind) || !DEPENDENCY_KINDS.has(to.object.kind)) {
        return [];
      }
      // A dependency of a relation on itself says nothing, once its partitions are rolled up.
      const [fromRoot, toRoot] = [rolled(from), rolled(to)];
      if (fromRoot.relation !== null && fromRoot.relation === toRoot.relation) return [];
      return [{ from: fromRoot.object, to: toRoot.object }];
    }),
  );
  /** An endpoint on a partition is the same object on its root; `relation` is then the root's key. */
  function rolled({ object, relation }: Identified): {
    object: ObjectRef;
    relation: string | null;
  } {
    if (relation === null) return { object, relation: null };
    const [schema, name] = relation;
    const root = rootOf(schema, name);
    const key = relationKey(root.schema, root.name);
    if (key === relationKey(schema, name)) return { object, relation: key };
    if (object.parent === null) {
      return { object: { ...object, schema: root.schema, name: root.name }, relation: key };
    }
    return {
      object: {
        ...object,
        parent: `${root.schema}.${root.name}`,
        schema: object.schema === schema ? root.schema : object.schema,
      },
      relation: key,
    };
  }

  // What each named role may do; a partition's row is its root's, and a schema's USAGE is one row.
  const held = new Map<string, CatalogSnapshot["privileges"][number]>();
  const hold = (
    role: string,
    on: CatalogSnapshot["privileges"][number]["on"],
    schema: string,
    name: string,
    signature: string | null,
    granted: string[],
  ): void => {
    if (granted.length === 0) return;
    const key = JSON.stringify([role, on, schema, name, signature]);
    const entry = held.get(key) ?? { role, on, schema, name, signature, granted: [] };
    entry.granted = [...new Set([...entry.granted, ...granted])].sort(compareText);
    held.set(key, entry);
  };
  for (const row of of("relation-privileges")) {
    const schema = text(row, "schema_name");
    const name = text(row, "name");
    const role = text(row, "role_name");
    if (flag(row, "schema_usage")) hold(role, "schema", schema, schema, null, ["USAGE"]);
    const root = rootOf(schema, name);
    if (root.schema !== schema || root.name !== name) continue;
    hold(
      role,
      "relation",
      schema,
      name,
      null,
      (
        [
          ["can_select", "SELECT"],
          ["can_insert", "INSERT"],
          ["can_update", "UPDATE"],
          ["can_delete", "DELETE"],
        ] as const
      )
        .filter(([key]) => flag(row, key))
        .map(([, privilege]) => privilege),
    );
  }
  for (const row of of("routine-privileges")) {
    const schema = text(row, "schema_name");
    const role = text(row, "role_name");
    if (flag(row, "schema_usage")) hold(role, "schema", schema, schema, null, ["USAGE"]);
    hold(
      role,
      "function",
      schema,
      text(row, "name"),
      text(row, "arguments"),
      flag(row, "can_execute") ? ["EXECUTE"] : [],
    );
  }

  const comments = of("comments").flatMap((row) => {
    const on = objectRef(text(row, "object_type"), text(row, "object_identity"), viewKinds);
    const length = row["comment_length"];
    const marker = textOrNull(row, "shim");
    return on === null
      ? []
      : [
          {
            on,
            length_bucket: lengthBucket(typeof length === "number" ? length : 0),
            // The query gives a marker only; a server that answers with other text is not believed.
            shim: marker !== null && SHIM_MARKER.test(marker) ? marker : null,
          },
        ];
  });

  const cronJobs = of("cron-jobs").map((row) => {
    const overCap = capped("cron-jobs", row);
    const command = textOrNull(row, "command");
    return {
      name: textOrNull(row, "job_name") ?? `job ${text(row, "job_id")}`,
      schedule: text(row, "schedule"),
      active: flag(row, "active"),
      command: overCap ? null : expression("cron-jobs", command),
      over_cap: overCap,
    };
  });

  // A row whose identifying text passed the field cap has nothing to name it by: it is left out and counted.
  const keptRows = new Map(
    [
      "extensions",
      "vault-secrets",
      "queues",
      "buckets",
      "security-labels",
      "auth-migration",
      "storage-migration",
    ].map((query) => [query, of(query).filter((row) => !capped(query, row))]),
  );
  const kept = (query: string): readonly Row[] => keptRows.get(query) ?? [];

  const coverage = options.coverage.map((entry): CoverageEntry => {
    const count = limited.get(entry.query);
    if (count === undefined || entry.status !== "complete") return { ...entry };
    return {
      ...entry,
      status: "limit-exceeded",
      detail: `${String(count)} over the size limit`,
    };
  });

  return {
    schema_version: 1,
    header: {
      tool_version: options.toolVersion,
      server_version_num: options.serverVersionNum,
      created_at: options.createdAt,
      label: options.label,
      tls: options.tls,
      connecting_role: { ...options.connectingRole },
      platform_host: options.platformHost,
      confidential: true,
    },
    coverage: sorted(coverage, (entry) => [entry.query]),
    redaction: { ...redactor.counts },
    schemas: sorted(
      of("schemas").map((row) => ({
        name: text(row, "name"),
        owner: text(row, "owner"),
        extension: textOrNull(row, "extension"),
      })),
      (s) => [s.name],
    ),
    roles: sorted(roles, (r) => [r.name]),
    relations: sorted(relations, (r) => [r.schema, r.name]),
    constraints: sorted(constraints, (c) => [c.schema, c.table, c.name, c.kind]),
    policies: sorted(policies, (p) => [p.schema, p.table, p.name]),
    routines: sorted(routines, (r) => [r.schema, r.name, r.signature]),
    triggers: sorted(triggers, (t) => [t.schema, t.table, t.name]),
    event_triggers: sorted(
      of("event-triggers").map((row) => ({
        name: text(row, "name"),
        event: text(row, "event"),
        routine: routineRef(row),
        enabled: text(row, "enabled") !== "D",
      })),
      (e) => [e.name],
    ),
    grants: sorted(grants, (g) => [
      g.on,
      g.schema,
      g.name,
      g.signature,
      g.grantee,
      g.privilege,
      g.grantor,
    ]),
    default_privileges: sorted(
      of("default-privileges").flatMap((row) => {
        const objectType = lookup(DEFAULT_PRIVILEGE_TYPES, text(row, "object_type"));
        if (objectType === undefined) return [];
        return [
          {
            role: text(row, "role_name"),
            schema: textOrNull(row, "schema_name"),
            object_type: objectType,
            grantee: text(row, "grantee"),
            privilege: text(row, "privilege"),
            grantable: flag(row, "grantable"),
          },
        ];
      }),
      (d) => [d.role, d.schema, d.object_type, d.grantee, d.privilege],
    ),
    publications: sorted(
      of("publications").map((row) => {
        const name = text(row, "name");
        return {
          name,
          owner: text(row, "owner"),
          all_tables: flag(row, "all_tables"),
          tables: sorted(
            unique(
              of("publication-tables")
                .filter((t) => text(t, "publication_name") === name)
                .map((t) => {
                  const root = rootOf(text(t, "schema_name"), text(t, "table_name"));
                  return { schema: root.schema, table: root.name };
                }),
            ),
            (t) => [t.schema, t.table],
          ),
          schemas: of("publication-schemas")
            .filter((s) => text(s, "publication_name") === name)
            .map((s) => text(s, "schema_name"))
            .sort(compareText),
        };
      }),
      (p) => [p.name],
    ),
    extensions: sorted(
      kept("extensions").map((row) => ({
        name: text(row, "name"),
        version: text(row, "version"),
        schema: text(row, "schema_name"),
      })),
      (e) => [e.name],
    ),
    privileges: sorted([...held.values()], (p) => [p.role, p.on, p.schema, p.name, p.signature]),
    database_settings: sorted(databaseSettings, (s) => [s.name, s.database]),
    dependencies: sorted(dependencies, (d) => [
      d.from.kind,
      d.from.schema,
      d.from.name,
      d.from.signature,
      d.from.parent,
      d.to.kind,
      d.to.schema,
      d.to.name,
      d.to.signature,
      d.to.parent,
    ]),
    comments: sorted(comments, (c) => [
      c.on.kind,
      c.on.schema,
      c.on.name,
      c.on.signature,
      c.on.parent,
    ]),
    cron_jobs: sorted(cronJobs, (j) => [j.name, j.schedule]),
    vault_secrets: sorted(
      kept("vault-secrets").map((row) => ({ name: text(row, "name") })),
      (v) => [v.name],
    ),
    queues: sorted(
      kept("queues").map((row) => ({
        name: text(row, "name"),
        unlogged: flag(row, "unlogged"),
        partitioned: flag(row, "partitioned"),
      })),
      (q) => [q.name],
    ),
    buckets: sorted(
      kept("buckets").map((row) => ({
        id: text(row, "id"),
        name: text(row, "name"),
        public: flag(row, "public"),
      })),
      (b) => [b.id, b.name],
    ),
    platform_migrations: {
      auth: migrationId(kept("auth-migration")[0], "version"),
      storage: migrationId(kept("storage-migration")[0], "name"),
    },
    foreign_servers: sorted(
      of("foreign-servers").map((row) => ({
        name: text(row, "name"),
        wrapper: text(row, "wrapper"),
        handler_extension: textOrNull(row, "handler_extension"),
      })),
      (f) => [f.name, f.wrapper],
    ),
    user_mappings: sorted(
      of("user-mappings").map((row) => ({ server: text(row, "server"), role: text(row, "role") })),
      (m) => [m.server, m.role],
    ),
    security_labels: sorted(
      kept("security-labels").map((row) => ({
        provider: text(row, "provider"),
        object_type: text(row, "object_type"),
        schema: textOrNull(row, "schema_name"),
        name: text(row, "name"),
      })),
      (l) => [l.provider, l.object_type, l.schema, l.name],
    ),
  };
}

function routineRef(row: Row): RoutineRef {
  return {
    schema: text(row, "function_schema_name"),
    name: text(row, "function_name"),
    signature: text(row, "function_arguments"),
  };
}

function grant(
  row: Row,
  on: CatalogSnapshot["grants"][number]["on"],
  schema: string | null,
  name: string,
  signature: string | null,
): CatalogSnapshot["grants"][number] {
  return {
    on,
    schema,
    name,
    signature,
    grantor: text(row, "grantor"),
    grantee: text(row, "grantee"),
    privilege: text(row, "privilege"),
    grantable: flag(row, "grantable"),
  };
}

/**
 * The roll-up of a per-table list: each root keeps all its own entries and adds what its partitions
 * add. A partition's entry is dropped only when an entry with the same content is already kept, so an
 * entry with the same name but other content is kept as well. The partitions' entries are taken in the
 * order of their whole content, so the result does not depend on the order of the rows.
 */
function rollUpByTable<T>(
  items: readonly { item: T; partition: boolean }[],
  table: (item: T) => string,
  content: (item: T) => string,
): T[] {
  const groups = new Map<string, { item: T; partition: boolean; whole: string }[]>();
  for (const entry of items) {
    const key = table(entry.item);
    groups.set(key, [...(groups.get(key) ?? []), { ...entry, whole: JSON.stringify(entry.item) }]);
  }
  return [...groups.values()].flatMap((group) => {
    const seen = new Set<string>();
    const kept: T[] = [];
    const ordered = group.sort(
      (a, b) => Number(a.partition) - Number(b.partition) || compareText(a.whole, b.whole),
    );
    for (const { item, partition } of ordered) {
      const body = content(item);
      if (partition && seen.has(body)) continue;
      seen.add(body);
      kept.push(item);
    }
    return kept;
  });
}

/** True when two snapshots are equal apart from the time they were created. */
export function compareSnapshots(a: CatalogSnapshot, b: CatalogSnapshot): boolean {
  const withoutTime = (s: CatalogSnapshot): CatalogSnapshot => ({
    ...s,
    header: { ...s.header, created_at: "" },
  });
  return canonicalJson(withoutTime(a)) === canonicalJson(withoutTime(b));
}

/**
 * The snapshot lists whose rows one collector query alone supplies, and so may be cut at the size limit.
 * Routines are not among them: a routine is the owner a grant is read against, so only its body is cut.
 */
const SHEDDABLE: readonly (readonly [keyof CatalogSnapshot, string])[] = [
  ["comments", "comments"],
  ["constraints", "constraints"],
  ["dependencies", "dependencies"],
  ["policies", "policies"],
  ["triggers", "triggers"],
];

const SHED_DETAIL = "left out at the snapshot size limit";
/** Room for the status and the note a coverage entry gains when its list loses rows. */
const SHED_NOTE_RESERVE = 160;
const bytesOf = (text: string): number => Buffer.byteLength(text, "utf8");
/** An entry inside a list sits four columns deeper than it is sized alone, and is followed by a comma. */
const sizeInList = (entry: unknown): number => {
  const text = canonicalJson(entry);
  return bytesOf(text) + 4 * (text.split("\n").length - 1) + 1;
};

interface Sheddable {
  key: keyof CatalogSnapshot;
  query: string;
  sizes: number[];
  total: number;
  /** The list with every entry from `count` on cut, and how many entries that changed. */
  cut: (count: number) => { list: unknown[]; changed: number };
}

/**
 * Cuts a snapshot to fit a size limit, measured on its canonical form: the largest sheddable list
 * loses entries from its end, then the next largest if the excess remains, and the coverage entry of
 * each query that lost rows reads limit-exceeded with the count. Routines keep their place and lose
 * their bodies, from the end, as a list of their own sizes. A snapshot within the limit is returned as
 * it is. The result may still be over the limit when nothing is left to cut; the caller checks.
 */
export function shedToLimit(snapshot: CatalogSnapshot, limit: number): CatalogSnapshot {
  let excess = canonicalBytes(snapshot) - limit;
  if (excess <= 0) return snapshot;
  excess += Math.max(16, Math.ceil(limit / 1000));
  const lists: Sheddable[] = SHEDDABLE.map(([key, query]) => {
    const list = snapshot[key] as readonly unknown[];
    const sizes = list.map(sizeInList);
    return {
      key,
      query,
      sizes,
      total: sizes.reduce((sum, size) => sum + size, 0),
      cut: (count) => ({ list: list.slice(0, count), changed: list.length - count }),
    };
  });
  // A body that is already absent saves nothing and is not counted as left out.
  const bodySizes = snapshot.routines.map((routine) =>
    routine.body === null ? 0 : sizeInList(routine.body) - 4,
  );
  lists.push({
    key: "routines",
    query: "routines",
    sizes: bodySizes,
    total: bodySizes.reduce((sum, size) => sum + size, 0),
    cut: (count) => ({
      list: snapshot.routines.map((routine, index) =>
        index >= count ? { ...routine, body: null } : routine,
      ),
      changed: snapshot.routines.filter((routine, index) => index >= count && routine.body !== null)
        .length,
    }),
  });
  lists.sort((a, b) => b.total - a.total || compareText(a.key, b.key));

  const cut: Record<string, unknown> = {};
  const left = new Map<string, number>();
  for (const { key, query, sizes, cut: apply } of lists) {
    if (excess <= 0) break;
    // The coverage entry grows by its status and a note naming the count.
    excess += SHED_NOTE_RESERVE;
    let count = sizes.length;
    while (count > 0 && excess > 0) excess -= sizes[--count] ?? 0;
    const result = apply(count);
    cut[key] = result.list;
    left.set(query, result.changed);
  }
  return {
    ...snapshot,
    ...cut,
    coverage: snapshot.coverage.map((entry): CoverageEntry => {
      const dropped = left.get(entry.query);
      if (dropped === undefined || dropped === 0) return entry;
      const note = `${String(dropped)} ${SHED_DETAIL}`;
      return {
        ...entry,
        status: entry.status === "complete" ? "limit-exceeded" : entry.status,
        detail: entry.detail === null ? note : `${entry.detail}; ${note}`,
      };
    }),
  };
}
