import { confidenceRank, type Confidence, type Target } from "../model/enumerations.ts";
import type { Fact, FactBase, FactKind, SubjectFacts } from "../model/facts.ts";
import { compareText } from "../model/canonical.ts";
import {
  columnGrantRelation,
  databaseGrantKey,
  defaultPrivilegeSubject,
  grantSubject,
  qualifiedName,
  RELATION_SUBJECT_KINDS,
  subjectKey,
  type Subject,
} from "../model/finding.ts";
import type { PlatformInventory } from "../model/inventory.ts";
import type { CatalogSnapshot, Token } from "../model/snapshot.ts";
import { dottedRelations, isShimGrant, isShimObject, type ShimObjects } from "../shims/objects.ts";
import { isName, isPunctuation, nameOf } from "../model/tokens.ts";
import { coverageIncomplete } from "./platform.ts";

export interface ExtractOptions {
  exposedSchemas: readonly string[];
  /** Schemas the platform owns; their objects are not user objects. */
  managedSchemas: readonly string[];
  /**
   * Managed schemas that tooling creates: their objects are the platform's even when the inventory
   * lacks them.
   */
  toolingSchemas: readonly string[];
  /**
   * The platform inventory the scan matched or came nearest to. With one, an object of a managed schema
   * is skipped only when the inventory lists it or its schema is a tooling schema; without, every
   * object of a managed schema is skipped.
   */
  inventory?: PlatformInventory | undefined;
  /** The objects of recognised shims: they are no subject and no fact of the database. */
  shimmed?: ShimObjects | undefined;
  /** Filled with the key of each subject admitted only because the inventory does not list it. */
  admitted?: Set<string> | undefined;
}

const SYSTEM_SCHEMAS: ReadonlySet<string> = new Set(["pg_catalog", "information_schema"]);
/** A name followed by `(` after one of these words is a relation with a column list, not a call. */
export const RELATION_INTRODUCERS: ReadonlySet<string> = new Set(["into", "references", "table"]);
const CALLER_KINDS: ReadonlySet<string> = new Set([
  "function",
  "trigger",
  "policy",
  "view",
  "materialized-view",
  "column-default",
  "constraint",
  "column",
]);
const DEPENDENT_KINDS: ReadonlySet<string> = new Set([
  "policy",
  "column-default",
  "constraint",
  "view",
  "materialized-view",
  "trigger",
]);

function compare(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return compareText(a, b);
}

function compareSubjects(a: Subject, b: Subject): number {
  return (
    compare(a.kind, b.kind) ||
    compare(a.schema, b.schema) ||
    compare(a.name, b.name) ||
    compare(a.signature, b.signature) ||
    compare(a.parent, b.parent)
  );
}

function fact(
  kind: FactKind,
  value: string,
  source: Fact["source"],
  confidence: Confidence = "certain",
  target: Target = "static",
): Fact {
  return { kind, value, source, confidence, target };
}

/** A fact the catalog states outright. */
function stated(kind: FactKind, value: string): Fact {
  return fact(kind, value, "catalog-dependency");
}

/**
 * The facts of one token stream. `level` is the confidence a static match has; a match that touches
 * dynamic SQL is possible and dynamic whatever the level. A bare call is resolved against
 * `searchPath` when there is one.
 */
function scan(tokens: readonly Token[], level: Confidence, searchPath: readonly string[] | null) {
  const found: Fact[] = [];
  const emit = (kind: FactKind, value: string, span: readonly Token[]): void => {
    const dynamic = span.some((token) => token.dynamic === true);
    found.push(
      fact(
        kind,
        value,
        "token-stream",
        dynamic ? "possible" : level,
        dynamic ? "dynamic" : "static",
      ),
    );
  };
  const readsSetting = (span: readonly Token[], argument: Token | undefined): void => {
    if (argument?.t === "kept-string") emit("reads-setting", argument.v, [...span, argument]);
  };

  let at = 0;
  while (at < tokens.length) {
    const first = tokens[at];
    if (!isName(first) || isPunctuation(tokens[at - 1], ".")) {
      at++;
      continue;
    }
    let end = at + 1;
    while (isPunctuation(tokens[end], ".") && isName(tokens[end + 1])) end += 2;
    const parts = (end - at + 1) / 2;
    const open = isPunctuation(tokens[end], "(");
    const second = tokens[at + 2];
    if (parts >= 2 && second !== undefined) {
      const qualified = `${nameOf(first)}.${nameOf(second)}`;
      const previous = tokens[at - 1];
      const introduced = previous?.t === "keyword" && RELATION_INTRODUCERS.has(previous.v);
      if (parts === 2 && open && !introduced) {
        emit("calls-routine", qualified, tokens.slice(at, end + 1));
        if (qualified === "pg_catalog.current_setting") {
          readsSetting(tokens.slice(at, end + 1), tokens[end + 1]);
        }
      } else {
        emit("references-relation", qualified, tokens.slice(at, end));
      }
    } else if (open) {
      const name = nameOf(first);
      if (name === "current_setting") {
        readsSetting(tokens.slice(at, end + 1), tokens[end + 1]);
      } else if (searchPath !== null && first.t === "identifier") {
        for (const schema of searchPath) {
          const dynamic = first.dynamic === true || tokens[end]?.dynamic === true;
          found.push(
            fact(
              "calls-routine",
              `${schema}.${name}`,
              "token-stream",
              "possible",
              dynamic ? "dynamic" : "static",
            ),
          );
        }
      }
    }
    at = end;
  }
  return found;
}

/** The `schema.name` of every routine and relation a token stream refers to. */
export function referencedNames(
  tokens: readonly Token[],
  searchPath: readonly string[] | null,
): string[] {
  return scan(tokens, "probable", searchPath)
    .filter(({ kind }) => kind === "calls-routine" || kind === "references-relation")
    .map(({ value }) => value);
}

/** The schema-qualified name at the start of a column's type text, without typmod or array marks. */
export function typeName(type: string): { schema: string; name: string } | null {
  const part = '("(?:[^"]|"")+"|[^".\\s(\\[]+)';
  const match = new RegExp(`^${part}\\.${part}`).exec(type);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  const plain = (text: string): string =>
    text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text;
  return { schema: plain(match[1]), name: plain(match[2]) };
}

/** `schema.name` of a column's type, unless it is PostgreSQL's own. */
function qualifiedType(type: string): string | null {
  const found = typeName(type);
  return found === null || SYSTEM_SCHEMAS.has(found.schema)
    ? null
    : `${found.schema}.${found.name}`;
}

/** One entry per (kind, value, source): the strongest, then the static one. Sorted. */
function settle(facts: readonly Fact[]): Fact[] {
  const best = new Map<string, Fact>();
  for (const item of facts) {
    const key = JSON.stringify([item.kind, item.value, item.source]);
    const held = best.get(key);
    const better =
      held === undefined ||
      confidenceRank(item.confidence) < confidenceRank(held.confidence) ||
      (item.confidence === held.confidence && item.target === "static" && held.target !== "static");
    if (better) best.set(key, item);
  }
  return [...best.values()].sort(
    (a, b) => compare(a.kind, b.kind) || compare(a.value, b.value) || compare(a.source, b.source),
  );
}

export function extractFacts(snapshot: CatalogSnapshot, options: ExtractOptions): FactBase {
  const exposedSchemas = new Set(options.exposedSchemas);
  const managedSchemas = new Set(options.managedSchemas);
  const toolingSchemas = new Set(options.toolingSchemas);
  const isSystem = (schema: string | null): boolean =>
    schema !== null && SYSTEM_SCHEMAS.has(schema);
  const isPlatform = (schema: string | null): boolean =>
    isSystem(schema) || (schema !== null && managedSchemas.has(schema));

  const inventoried = new Set(options.inventory?.objects.map(subjectKey));
  const listedGrants = new Set(options.inventory?.database_grants.map(databaseGrantKey));
  const admitted = options.admitted ?? new Set<string>();
  const shimmed: ShimObjects = options.shimmed ?? {
    schemas: new Set(),
    roles: new Set(),
    tables: new Set(),
    functions: new Set(),
  };
  // The tables of a managed schema that the inventory does not list: what hangs on one is admitted too.
  const admittedTables = new Set<string>();
  /** Whether what hangs on a table (a constraint, a publication membership) is the platform's. */
  const isPlatformPart = (schema: string, table: string): boolean =>
    isPlatform(schema) && !admittedTables.has(`${schema}.${table}`);
  /**
   * Whether an object is the platform's, not the user's. A managed schema's object counts as the
   * platform's unless an inventory is in use, does not list it and the schema is not a tooling
   * schema; that one is recorded as admitted.
   */
  const isPlatformObject = (schema: string | null, object: Subject): boolean => {
    if (!isPlatform(schema)) return false;
    if (isSystem(schema) || options.inventory === undefined) return true;
    if (schema !== null && toolingSchemas.has(schema)) return true;
    if (inventoried.has(subjectKey(object))) return true;
    admitted.add(subjectKey(object));
    return false;
  };

  const drafts = new Map<string, { subject: Subject; facts: Fact[]; exposed: boolean }>();
  const functionsByName = new Map<string, Fact[][]>();

  // One subject per identity: a second source of the same subject (a grant from another grantor, say)
  // adds its facts to the first.
  function add(subject: Subject, facts: Fact[], exposed = false): void {
    if (isShimObject(shimmed, subject)) return;
    const key = subjectKey(subject);
    const held = drafts.get(key);
    if (held !== undefined) {
      held.facts.push(...facts);
      held.exposed ||= exposed;
      return;
    }
    drafts.set(key, { subject, facts, exposed });
    if (subject.kind === "function") {
      const name = qualifiedName(subject);
      functionsByName.set(name, [...(functionsByName.get(name) ?? []), facts]);
    }
  }
  const subject = (
    kind: Subject["kind"],
    schema: string | null,
    name: string,
    parent: string | null = null,
    signature: string | null = null,
  ): Subject => ({ kind, schema, name, signature, parent });
  const expression = (
    tokens: readonly Token[] | undefined,
    level: Confidence,
    searchPath: readonly string[] | null = null,
  ): Fact[] => (tokens === undefined ? [] : scan(tokens, level, searchPath));

  // What each pack-named role may do, by object. A privilege on an object counts only with USAGE on
  // its schema: without it the object cannot be reached.
  const usage = new Set(
    snapshot.privileges
      .filter((row) => row.on === "schema" && row.granted.includes("USAGE"))
      .map((row) => JSON.stringify([row.role, row.name])),
  );
  const privileges = new Map<string, string[]>();
  for (const row of snapshot.privileges) {
    if (row.on !== "schema" && !usage.has(JSON.stringify([row.role, row.schema]))) continue;
    const key = JSON.stringify([row.on, row.schema, row.name, row.signature]);
    privileges.set(key, [
      ...(privileges.get(key) ?? []),
      ...row.granted.map((privilege) => `${row.role}:${privilege}`),
    ]);
  }
  const privilegeFacts = (
    on: string,
    schema: string,
    name: string,
    signature: string | null,
  ): Fact[] =>
    (privileges.get(JSON.stringify([on, schema, name, signature])) ?? []).map((value) =>
      stated("privilege", value),
    );

  const ownedRelations = new Set<string>();
  const ownedFunctions = new Set<string>();
  for (const relation of snapshot.relations) {
    if (relation.extension !== null) ownedRelations.add(`${relation.schema}.${relation.name}`);
  }
  for (const routine of snapshot.routines) {
    if (routine.extension !== null) ownedFunctions.add(`${routine.schema}.${routine.name}`);
  }

  // Owner privileges are implicit: a grant to the owner is not a tie.
  const owners = new Map<string, string>();
  for (const relation of snapshot.relations) {
    owners.set(`relation:${relation.schema}.${relation.name}`, relation.owner);
  }
  for (const routine of snapshot.routines) {
    owners.set(`function:${routine.schema}.${routine.name}(${routine.signature})`, routine.owner);
  }
  for (const schema of snapshot.schemas) owners.set(`schema:${schema.name}`, schema.owner);
  // A list that was read in part may lack the object a grant is on; its owner and its extension are
  // then unknown, and a grant without them would be a tie the whole read would have dropped.
  const ownerUnknown = (grant: CatalogSnapshot["grants"][number], objectName: string): boolean => {
    if (grant.on === "function") {
      return (
        coverageIncomplete(snapshot, "routines") &&
        !owners.has(`function:${grant.schema}.${grant.name}(${grant.signature ?? ""})`)
      );
    }
    if (grant.on === "table" || grant.on === "column" || grant.on === "sequence") {
      return (
        coverageIncomplete(snapshot, "relations") &&
        !owners.has(`relation:${grant.schema}.${objectName}`)
      );
    }
    return false;
  };
  const ownerOf = (
    grant: CatalogSnapshot["grants"][number],
    objectName: string,
  ): string | undefined => {
    switch (grant.on) {
      case "table":
      case "column":
      case "sequence":
        return owners.get(`relation:${grant.schema}.${objectName}`);
      case "function":
        return owners.get(`function:${grant.schema}.${grant.name}(${grant.signature ?? ""})`);
      case "schema":
        return owners.get(`schema:${grant.name}`);
      default:
        return undefined;
    }
  };

  for (const relation of snapshot.relations) {
    const kind = relation.kind === "sequence" ? undefined : RELATION_SUBJECT_KINDS[relation.kind];
    if (kind === undefined || relation.extension !== null) continue;
    const drafted = subject(kind, relation.schema, relation.name);
    if (isPlatformObject(relation.schema, drafted)) continue;
    const table = `${relation.schema}.${relation.name}`;
    if (admitted.has(subjectKey(drafted))) admittedTables.add(table);
    const facts = [
      stated("in-schema", relation.schema),
      ...privilegeFacts("relation", relation.schema, relation.name, null),
      ...expression(relation.definition?.tokens, "certain"),
    ];
    add(drafted, facts, exposedSchemas.has(relation.schema));
    // A column belongs to its table: it is admitted with it.
    const part = (kindOf: Subject["kind"], name: string): Subject => {
      const child = subject(kindOf, relation.schema, name, table);
      if (admitted.has(subjectKey(drafted))) admitted.add(subjectKey(child));
      return child;
    };
    for (const column of relation.columns) {
      const type = qualifiedType(column.type);
      add(part("column", column.name), [
        ...(type === null ? [] : [stated("references-type", type)]),
        ...expression(column.generated?.tokens, "certain"),
      ]);
      if (column.default !== null) {
        add(part("column-default", column.name), expression(column.default.tokens, "certain"));
      }
    }
  }

  for (const constraint of snapshot.constraints) {
    const table = `${constraint.schema}.${constraint.table}`;
    if (isPlatformPart(constraint.schema, constraint.table) || ownedRelations.has(table)) continue;
    const drafted = subject("constraint", constraint.schema, constraint.name, table);
    if (admittedTables.has(table)) admitted.add(subjectKey(drafted));
    add(drafted, [
      stated("in-schema", constraint.schema),
      ...(constraint.kind === "foreign-key" && constraint.references !== null
        ? [
            stated(
              "references-relation",
              `${constraint.references.schema}.${constraint.references.table}`,
            ),
          ]
        : []),
      ...expression(constraint.definition.tokens, "certain"),
    ]);
  }

  for (const policy of snapshot.policies) {
    if (isSystem(policy.schema)) continue;
    const table = `${policy.schema}.${policy.table}`;
    add(subject("policy", policy.schema, policy.name, table), [
      stated("in-schema", policy.schema),
      stated("references-relation", table),
      ...policy.roles.filter((role) => role !== "public").map((role) => stated("names-role", role)),
      ...expression(policy.using?.tokens, "certain"),
      ...expression(policy.with_check?.tokens, "certain"),
    ]);
  }

  for (const trigger of snapshot.triggers) {
    if (isSystem(trigger.schema)) continue;
    const table = `${trigger.schema}.${trigger.table}`;
    add(subject("trigger", trigger.schema, trigger.name, table), [
      stated("in-schema", trigger.schema),
      stated("references-relation", table),
      stated("calls-routine", `${trigger.routine.schema}.${trigger.routine.name}`),
      ...expression(trigger.definition.tokens, "certain"),
    ]);
  }

  for (const routine of snapshot.routines) {
    const signature = routine.signature;
    const drafted = subject("function", routine.schema, routine.name, null, signature);
    if (routine.extension !== null || isPlatformObject(routine.schema, drafted)) continue;
    add(
      drafted,
      [
        stated("in-schema", routine.schema),
        ...privilegeFacts("function", routine.schema, routine.name, signature),
        ...expression(routine.body?.tokens, "probable", routine.search_path),
      ],
      exposedSchemas.has(routine.schema),
    );
  }

  const dotted = dottedRelations(snapshot);
  for (const grant of snapshot.grants) {
    const schema = grant.on === "schema" ? grant.name : grant.schema;
    const objectName = grant.on === "column" ? columnGrantRelation(grant.name) : grant.name;
    const granted = grantSubject(grant);
    if (grant.on === "database" && options.inventory !== undefined) {
      if (listedGrants.has(databaseGrantKey(grant))) continue;
      admitted.add(subjectKey(granted));
    } else if (isPlatformObject(schema, granted)) continue;
    if (isShimGrant(shimmed, grant, dotted)) continue;
    if (ownerOf(grant, objectName) === grant.grantee || ownerUnknown(grant, objectName)) continue;
    if (grant.on === "function" && ownedFunctions.has(`${grant.schema}.${grant.name}`)) continue;
    if (
      (grant.on === "table" || grant.on === "column" || grant.on === "sequence") &&
      ownedRelations.has(`${grant.schema}.${objectName}`)
    )
      continue;
    add(granted, [
      stated("names-role", grant.grantee),
      stated("privilege", `${grant.grantee}:${grant.privilege}`),
      ...(schema === null ? [] : [stated("in-schema", schema)]),
    ]);
  }

  for (const entry of snapshot.default_privileges) {
    const drafted = defaultPrivilegeSubject(entry);
    if (isPlatformObject(entry.schema, drafted)) continue;
    add(drafted, [
      stated("names-role", entry.grantee),
      ...(entry.schema === null ? [] : [stated("in-schema", entry.schema)]),
    ]);
  }

  for (const role of snapshot.roles) {
    for (const setting of role.settings) {
      add(subject("role-setting", null, role.name, setting.name), [
        stated("role-setting", setting.name),
        stated("names-role", role.name),
      ]);
    }
  }

  // Every installed extension is a subject, wherever it is installed (pg_cron, for one, lives in pg_catalog).
  for (const extension of snapshot.extensions) {
    add(subject("extension", extension.schema, extension.name), [
      stated("extension", extension.name),
      stated("in-schema", extension.schema),
    ]);
  }

  // Configuration relations: what the snapshot lists by name, never a value.
  for (const job of snapshot.cron_jobs) {
    add(subject("cron-job", null, job.name), expression(job.command?.tokens, "probable"));
  }
  for (const secret of snapshot.vault_secrets) add(subject("vault-secret", null, secret.name), []);
  for (const queue of snapshot.queues) add(subject("queue", null, queue.name), []);
  for (const bucket of snapshot.buckets) {
    add(subject("bucket", null, bucket.name === "" ? bucket.id : bucket.name), []);
  }
  for (const server of snapshot.foreign_servers) {
    add(
      subject("foreign-server", null, server.name),
      server.handler_extension === null ? [] : [stated("extension", server.handler_extension)],
    );
  }
  for (const mapping of snapshot.user_mappings) {
    add(subject("user-mapping", null, mapping.server, mapping.role), [
      stated("names-role", mapping.role),
    ]);
  }
  const installed = new Set(snapshot.extensions.map((extension) => extension.name));
  for (const label of snapshot.security_labels) {
    // pg_seclabels.objname already leads with the schema; the subject carries it once, as a grant does.
    // The schema leads plain, or double-quoted (inner quotes doubled) when it needs quoting.
    const prefixes =
      label.schema === null ? [] : [`${label.schema}.`, `"${label.schema.replaceAll('"', '""')}".`];
    const prefix = prefixes.find((candidate) => label.name.startsWith(candidate)) ?? "";
    const labelName = label.name.slice(prefix.length);
    add(subject("security-label", label.schema, labelName), [
      ...(installed.has(label.provider) ? [stated("extension", label.provider)] : []),
      ...(label.schema === null ? [] : [stated("in-schema", label.schema)]),
    ]);
  }

  for (const publication of snapshot.publications) {
    for (const table of publication.tables) {
      if (isPlatformPart(table.schema, table.table)) continue;
      const drafted = subject("publication-table", table.schema, table.table, publication.name);
      if (admittedTables.has(`${table.schema}.${table.table}`)) admitted.add(subjectKey(drafted));
      add(drafted, [
        stated("publication-member", publication.name),
        stated("references-relation", `${table.schema}.${table.table}`),
      ]);
    }
  }

  // The catalog's recorded dependencies. A function matches by schema and name because the two
  // sources write its arguments differently.
  for (const { from, to } of snapshot.dependencies) {
    if (to.schema === null) continue;
    const name = `${to.schema}.${to.name}`;
    let made: Fact | null = null;
    if (to.kind === "function") made = fact("calls-routine", name, "catalog-dependency");
    else if (to.kind === "table" || to.kind === "view" || to.kind === "materialized-view") {
      made = fact("references-relation", name, "catalog-dependency");
    } else if (to.kind === "type") made = fact("references-type", name, "catalog-dependency");
    if (made === null) continue;
    const targets =
      from.kind === "function"
        ? (functionsByName.get(qualifiedName(from)) ?? [])
        : DEPENDENT_KINDS.has(from.kind)
          ? [drafts.get(subjectKey(from))?.facts].filter((facts) => facts !== undefined)
          : [];
    for (const facts of targets) facts.push(made);
  }

  const subjects: SubjectFacts[] = [...drafts.values()]
    .map((draft) => ({ ...draft, facts: settle(draft.facts) }))
    .sort((a, b) => compareSubjects(a.subject, b.subject));

  const calls: FactBase["calls"] = subjects
    .filter((entry) => CALLER_KINDS.has(entry.subject.kind))
    .flatMap((entry) =>
      entry.facts
        .filter((item) => item.kind === "calls-routine")
        .map((item) => ({
          caller: entry.subject,
          callee: item.value,
          confidence: item.confidence,
          target: item.target,
        })),
    );

  const database = settle([
    ...snapshot.extensions.map((extension) => stated("extension", extension.name)),
    ...snapshot.schemas
      .filter((schema) => !shimmed.schemas.has(schema.name))
      .map((schema) => stated("in-schema", schema.name)),
    ...snapshot.roles
      .filter((role) => !shimmed.roles.has(role.name))
      .map((role) => stated("names-role", role.name)),
    ...snapshot.publications.map((publication) => stated("publication-member", publication.name)),
    ...snapshot.roles.flatMap((role) =>
      role.settings.map((setting) => stated("role-setting", setting.name)),
    ),
  ]);

  return { subjects, database, calls };
}
