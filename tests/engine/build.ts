import type { CatalogSnapshot, Expression, Token } from "../../src/model/snapshot.ts";

const PUNCTUATION = new Set([".", "(", ")", ",", ";", "::"]);
const OPERATORS = new Set(["=", "->>", "<>", "*", "||"]);

/**
 * Tokens from text: `K:` keyword, `S:` kept string, `R:` redacted string, `N:` number, a trailing
 * `~` marks a dynamic token; anything else is an identifier, quoted ones keep their quotes.
 */
export function toks(text: string): Expression {
  const tokens = text
    .split(" ")
    .filter((word) => word !== "")
    .map((raw): Token => {
      const dynamic = raw.endsWith("~") && raw.length > 1;
      const word = dynamic ? raw.slice(0, -1) : raw;
      const make = (t: Token["t"], v: string): Token =>
        dynamic ? { t, v, dynamic: true } : { t, v };
      if (PUNCTUATION.has(word)) return make("punctuation", word);
      if (OPERATORS.has(word)) return make("operator", word);
      if (word.startsWith("K:")) return make("keyword", word.slice(2));
      if (word.startsWith("S:")) return make("kept-string", word.slice(2));
      if (word.startsWith("R:")) return make("redacted-string", word.slice(2));
      if (word.startsWith("N:")) return make("number", word.slice(2));
      return make("identifier", word);
    });
  return { tokens };
}

export function emptySnapshot(): CatalogSnapshot {
  return {
    schema_version: 1,
    header: {
      tool_version: "0",
      server_version_num: 170000,
      created_at: "",
      label: null,
      tls: "none",
      connecting_role: {
        superuser: false,
        bypass_rls: false,
        owns_user_tables: false,
        can_write: false,
      },
      platform_host: false,
      confidential: true,
    },
    coverage: [],
    redaction: { strings: 0, numbers: 0, comments: 0 },
    schemas: [],
    roles: [],
    relations: [],
    constraints: [],
    policies: [],
    routines: [],
    triggers: [],
    event_triggers: [],
    grants: [],
    default_privileges: [],
    publications: [],
    extensions: [],
    privileges: [],
    database_settings: [],
    dependencies: [],
    comments: [],
    cron_jobs: [],
    vault_secrets: [],
    queues: [],
    buckets: [],
    platform_migrations: { auth: null, storage: null },
    foreign_servers: [],
    user_mappings: [],
    security_labels: [],
  };
}

export function relation(
  schema: string,
  name: string,
  extra: Partial<CatalogSnapshot["relations"][number]> = {},
): CatalogSnapshot["relations"][number] {
  return {
    schema,
    name,
    kind: "table",
    owner: "o",
    rls_enabled: false,
    rls_forced: false,
    replica_identity: "default",
    extension: null,
    partitions: 0,
    definition: null,
    columns: [],
    ...extra,
  };
}

export function routine(
  schema: string,
  name: string,
  body: string | null,
  extra: Partial<CatalogSnapshot["routines"][number]> = {},
): CatalogSnapshot["routines"][number] {
  return {
    schema,
    name,
    signature: "",
    kind: "function",
    language: "plpgsql",
    security_definer: false,
    owner: "o",
    search_path: null,
    result_type: "void",
    body: body === null ? null : toks(body),
    extension: null,
    ...extra,
  };
}

export function policy(
  schema: string,
  table: string,
  name: string,
  using: string | null,
  extra: Partial<CatalogSnapshot["policies"][number]> = {},
): CatalogSnapshot["policies"][number] {
  return {
    schema,
    table,
    name,
    command: "all",
    permissive: true,
    roles: ["public"],
    using: using === null ? null : toks(using),
    with_check: null,
    ...extra,
  };
}

/** A well-formed pack digest for a pack built by hand. */
export const NO_DIGEST = `sha256:${"0".repeat(64)}`;
