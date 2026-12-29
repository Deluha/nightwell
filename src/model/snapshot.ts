import type { CoverageStatus, TlsState } from "./enumerations.ts";
import type { Subject } from "./finding.ts";

// A catalog snapshot holds redacted text only: literals and long numbers are placeholders, and
// nothing in it identifies a host, a project or a user (R9). The collector sorts every array.

export const TOKEN_TYPES = [
  "keyword",
  "identifier",
  "operator",
  "punctuation",
  "redacted-string",
  "redacted-number",
  "number",
  "parameter",
  "kept-string",
] as const;
export type TokenType = (typeof TOKEN_TYPES)[number];

/** The buckets a redacted string, a long number or a comment length falls into, shortest first. */
export const LENGTH_BUCKETS = ["0", "1-7", "8-31", "32-127", "128+"] as const;
export type LengthBucket = (typeof LENGTH_BUCKETS)[number];

export const RELATION_KINDS = [
  "table",
  "partitioned-table",
  "view",
  "materialized-view",
  "foreign-table",
  "sequence",
] as const;
export const REPLICA_IDENTITIES = ["default", "nothing", "full", "index"] as const;
export const CONSTRAINT_KINDS = [
  "check",
  "foreign-key",
  "primary-key",
  "unique",
  "exclusion",
  "not-null",
  "trigger",
] as const;
export const POLICY_COMMANDS = ["all", "select", "insert", "update", "delete"] as const;
export const ROUTINE_KINDS = ["function", "procedure", "aggregate", "window"] as const;
export const GRANT_TARGETS = [
  "table",
  "column",
  "function",
  "schema",
  "sequence",
  "database",
  "type",
] as const;
/** What a role's effective privileges are asked about: a relation, a routine or a schema's USAGE. */
export const PRIVILEGE_TARGETS = ["relation", "function", "schema"] as const;
export const DEFAULT_PRIVILEGE_OBJECT_TYPES = [
  "table",
  "sequence",
  "function",
  "type",
  "schema",
] as const;

export interface Token {
  t: TokenType;
  v: string;
  dynamic?: true;
}

export interface Expression {
  tokens: Token[];
}

export type ObjectRef = Subject;

/** What the connecting role may do, as four facts; the role's name is never kept. */
export interface RolePosture {
  superuser: boolean;
  bypass_rls: boolean;
  /** The role owns a relation outside the system schemas. */
  owns_user_tables: boolean;
  /**
   * The role may insert into or update a column, or delete from or truncate a table, outside the
   * system schemas, by a privilege PUBLIC does not also hold: for insert and update, PUBLIC must hold
   * it neither on the table nor on that column; for delete and truncate, not on the table.
   */
  can_write: boolean;
}

export interface SnapshotHeader {
  tool_version: string;
  server_version_num: number;
  /** Volatile: never compared. */
  created_at: string;
  label: string | null;
  /** What the connection negotiated: no host or certificate detail, only the state. */
  tls: TlsState;
  connecting_role: RolePosture;
  /**
   * The connection host matched one of the pack's platform host shapes; the host itself is never kept.
   * A snapshot read from a file keeps what the file says.
   */
  platform_host: boolean;
  confidential: true;
}

export interface CoverageEntry {
  query: string;
  status: CoverageStatus;
  rows: number;
  detail: string | null;
}

export interface RedactionCounts {
  strings: number;
  numbers: number;
  comments: number;
}

export interface RoutineRef {
  schema: string;
  name: string;
  signature: string;
}

export interface CatalogSnapshot {
  schema_version: 1;
  header: SnapshotHeader;
  coverage: CoverageEntry[];
  redaction: RedactionCounts;
  schemas: { name: string; owner: string; extension: string | null }[];
  roles: {
    name: string;
    superuser: boolean;
    bypass_rls: boolean;
    can_login: boolean;
    member_of: string[];
    settings: { name: string; database: string | null; value: Expression }[];
  }[];
  relations: {
    schema: string;
    name: string;
    kind: (typeof RELATION_KINDS)[number];
    owner: string;
    rls_enabled: boolean;
    rls_forced: boolean;
    replica_identity: (typeof REPLICA_IDENTITIES)[number];
    extension: string | null;
    partitions: number;
    definition: Expression | null;
    columns: {
      name: string;
      type: string;
      default: Expression | null;
      generated: Expression | null;
    }[];
  }[];
  constraints: {
    schema: string;
    table: string;
    name: string;
    kind: (typeof CONSTRAINT_KINDS)[number];
    definition: Expression;
    references: { schema: string; table: string } | null;
  }[];
  policies: {
    schema: string;
    table: string;
    name: string;
    command: (typeof POLICY_COMMANDS)[number];
    permissive: boolean;
    roles: string[];
    using: Expression | null;
    with_check: Expression | null;
  }[];
  routines: {
    schema: string;
    name: string;
    signature: string;
    kind: (typeof ROUTINE_KINDS)[number];
    language: string;
    security_definer: boolean;
    owner: string;
    search_path: string[] | null;
    result_type: string;
    body: Expression | null;
    extension: string | null;
  }[];
  triggers: {
    schema: string;
    table: string;
    name: string;
    routine: RoutineRef;
    definition: Expression;
    enabled: boolean;
  }[];
  event_triggers: { name: string; event: string; routine: RoutineRef; enabled: boolean }[];
  grants: {
    on: (typeof GRANT_TARGETS)[number];
    schema: string | null;
    name: string;
    signature: string | null;
    grantor: string;
    grantee: string;
    privilege: string;
    grantable: boolean;
  }[];
  default_privileges: {
    role: string;
    schema: string | null;
    object_type: (typeof DEFAULT_PRIVILEGE_OBJECT_TYPES)[number];
    grantee: string;
    privilege: string;
    grantable: boolean;
  }[];
  publications: {
    name: string;
    owner: string;
    all_tables: boolean;
    tables: { schema: string; table: string }[];
    schemas: string[];
  }[];
  extensions: { name: string; version: string; schema: string }[];
  /** Effective privileges of the roles the rule pack names; a row with nothing granted is omitted. */
  privileges: {
    role: string;
    on: (typeof PRIVILEGE_TARGETS)[number];
    schema: string;
    name: string;
    signature: string | null;
    granted: string[];
  }[];
  /** Settings that apply to a database for every role. */
  database_settings: { name: string; database: string | null; value: Expression }[];
  dependencies: { from: ObjectRef; to: ObjectRef }[];
  /**
   * `shim` is the comment itself when the whole of it is a shim marker, else null; an older snapshot
   * lacks the field.
   */
  comments: { on: ObjectRef; length_bucket: LengthBucket; shim?: string | null }[];
  /**
   * Scheduled jobs; `command` is the command as redacted tokens, null when the row is over the field cap
   * or the redactor's token cap tripped (`over_cap` is false then). A name over the cap reads `job <id>`;
   * a schedule over it reads empty.
   */
  cron_jobs: {
    name: string;
    schedule: string;
    active: boolean;
    command: Expression | null;
    /** The name, schedule or command passed the field cap; the command was not read. */
    over_cap: boolean;
  }[];
  /** The name of each Vault secret; never the secret. */
  vault_secrets: { name: string }[];
  queues: { name: string; unlogged: boolean; partitioned: boolean }[];
  buckets: { id: string; name: string; public: boolean }[];
  /**
   * The newest migration each platform service recorded; null when its schema or table is absent,
   * or when the value is over the field cap or not plain.
   */
  platform_migrations: { auth: string | null; storage: string | null };
  /** `handler_extension` is the extension that owns the wrapper's handler function. */
  foreign_servers: { name: string; wrapper: string; handler_extension: string | null }[];
  /** The server and role of each user mapping; never its options. */
  user_mappings: { server: string; role: string }[];
  /** Where a security label sits; never the label. */
  security_labels: {
    provider: string;
    object_type: string;
    schema: string | null;
    name: string;
  }[];
}
