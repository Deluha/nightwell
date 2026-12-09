import { confidenceRank, type Confidence, type Target } from "../model/enumerations.ts";
import type { Fact, FactBase, FactKind, SubjectFacts } from "../model/facts.ts";
import { compareText } from "../model/canonical.ts";
import { qualifiedName, subjectKey, type Subject } from "../model/finding.ts";
import type { CatalogSnapshot, Token } from "../model/snapshot.ts";

export interface ExtractOptions {
  exposedSchemas: readonly string[];
  /** Schemas the platform owns; their objects are not user objects. */
  managedSchemas: readonly string[];
}

type Relation = CatalogSnapshot["relations"][number];

const SYSTEM_SCHEMAS: ReadonlySet<string> = new Set(["pg_catalog", "information_schema"]);
/** A name followed by `(` after one of these words is a relation with a column list, not a call. */
const RELATION_INTRODUCERS: ReadonlySet<string> = new Set(["into", "references", "table"]);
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
const RELATION_SUBJECT_KINDS = {
  table: "table",
  "partitioned-table": "table",
  view: "view",
  "materialized-view": "materialized-view",
  "foreign-table": "foreign-table",
} as const;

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

function isName(token: Token | undefined): token is Token {
  return token !== undefined && (token.t === "identifier" || token.t === "keyword");
}

function isPunctuation(token: Token | undefined, text: string): boolean {
  return token?.t === "punctuation" && token.v === text;
}

/** An identifier keeps its case; a quoted one loses its quotes, so it matches the catalog's name. */
function nameOf(token: Token): string {
  const { v } = token;
  if (token.t === "identifier" && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replaceAll('""', '"');
  }
  return v;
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

/** The schema-qualified name at the start of a column's type text, without typmod or array marks. */
function qualifiedType(type: string): string | null {
  const part = '("(?:[^"]|"")+"|[^".\\s(\\[]+)';
  const match = new RegExp(`^${part}\\.${part}`).exec(type);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  const plain = (text: string): string =>
    text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text;
  const schema = plain(match[1]);
  return SYSTEM_SCHEMAS.has(schema) ? null : `${schema}.${plain(match[2])}`;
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
  const isSystem = (schema: string | null): boolean =>
    schema !== null && SYSTEM_SCHEMAS.has(schema);
  const isPlatform = (schema: string | null): boolean =>
    isSystem(schema) || (schema !== null && managedSchemas.has(schema));

  const drafts = new Map<string, { subject: Subject; facts: Fact[]; exposed: boolean }>();
  const functionsByName = new Map<string, Fact[][]>();

  // One subject per identity: a second source of the same subject (a grant from another grantor, say)
  // adds its facts to the first, so a finding id is unique.
  function add(subject: Subject, facts: Fact[], exposed = false): void {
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

  const userRelation = (relation: Relation): boolean =>
    relation.extension === null && !isPlatform(relation.schema);

  for (const relation of snapshot.relations) {
    const kind = relation.kind === "sequence" ? undefined : RELATION_SUBJECT_KINDS[relation.kind];
    if (kind === undefined || !userRelation(relation)) continue;
    const table = `${relation.schema}.${relation.name}`;
    const facts = [
      stated("in-schema", relation.schema),
      ...privilegeFacts("relation", relation.schema, relation.name, null),
      ...expression(relation.definition?.tokens, "certain"),
    ];
    add(subject(kind, relation.schema, relation.name), facts, exposedSchemas.has(relation.schema));
    for (const column of relation.columns) {
      const type = qualifiedType(column.type);
      add(subject("column", relation.schema, column.name, table), [
        ...(type === null ? [] : [stated("references-type", type)]),
        ...expression(column.generated?.tokens, "certain"),
      ]);
      if (column.default !== null) {
        add(
          subject("column-default", relation.schema, column.name, table),
          expression(column.default.tokens, "certain"),
        );
      }
    }
  }

  for (const constraint of snapshot.constraints) {
    const table = `${constraint.schema}.${constraint.table}`;
    if (isPlatform(constraint.schema) || ownedRelations.has(table)) continue;
    add(subject("constraint", constraint.schema, constraint.name, table), [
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
    if (routine.extension !== null || isPlatform(routine.schema)) continue;
    const signature = routine.signature;
    const drafted = subject("function", routine.schema, routine.name, null, signature);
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

  for (const grant of snapshot.grants) {
    const schema = grant.on === "schema" ? grant.name : grant.schema;
    const objectName = grant.on === "column" ? (grant.name.split(".")[0] ?? "") : grant.name;
    if (isPlatform(schema) || ownerOf(grant, objectName) === grant.grantee) continue;
    if (grant.on === "function" && ownedFunctions.has(`${grant.schema}.${grant.name}`)) continue;
    if (
      (grant.on === "table" || grant.on === "column") &&
      ownedRelations.has(`${grant.schema}.${objectName}`)
    )
      continue;
    add(
      subject(
        "grant",
        grant.schema,
        grant.name,
        `${grant.on}:${grant.grantee}:${grant.privilege}`,
        grant.signature,
      ),
      [
        stated("names-role", grant.grantee),
        stated("privilege", `${grant.grantee}:${grant.privilege}`),
        ...(schema === null ? [] : [stated("in-schema", schema)]),
      ],
    );
  }

  for (const entry of snapshot.default_privileges) {
    if (isPlatform(entry.schema)) continue;
    add(
      subject(
        "default-privilege",
        entry.schema,
        entry.object_type,
        `${entry.role}:${entry.grantee}:${entry.privilege}`,
      ),
      [
        stated("names-role", entry.grantee),
        ...(entry.schema === null ? [] : [stated("in-schema", entry.schema)]),
      ],
    );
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
      if (isPlatform(table.schema)) continue;
      add(subject("publication-table", table.schema, table.table, publication.name), [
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
    ...snapshot.schemas.map((schema) => stated("in-schema", schema.name)),
    ...snapshot.roles.map((role) => stated("names-role", role.name)),
    ...snapshot.publications.map((publication) => stated("publication-member", publication.name)),
    ...snapshot.roles.flatMap((role) =>
      role.settings.map((setting) => stated("role-setting", setting.name)),
    ),
  ]);

  return { subjects, database, calls };
}
