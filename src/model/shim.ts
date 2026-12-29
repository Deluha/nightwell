/** `before-schema` shims are applied before the schema is loaded, `after-schema` shims after it. */
export const SHIM_STAGES = ["before-schema", "after-schema"] as const;
export type ShimStage = (typeof SHIM_STAGES)[number];

export const SHIM_OBJECT_KINDS = ["role", "schema", "function", "table"] as const;
export type ShimObjectKind = (typeof SHIM_OBJECT_KINDS)[number];

export const SHIM_ID_PATTERN = "^[a-z0-9-]+$";

/** The stand-in user table's unique constraints are this and a number. */
export const SHIM_KEY_PREFIX = "users_key_";
/** `data/shims/guard.remove.sql` holds the same pattern, and a test compares them. */
export const SHIM_KEY_PATTERN = `^${SHIM_KEY_PREFIX}[0-9]+$`;

/**
 * A comment that marks an object as a shim's: the shim's id and version. The one comment text that
 * leaves a scanned database; `queries/comments.sql` holds the same pattern, and a test compares them.
 */
export const SHIM_MARKER_PATTERN = "^nightwell-shim:[a-z0-9-]{1,64}:[0-9]{1,6}$";

/**
 * A lowercase identifier with an optional schema and an optional argument list. A name is written into
 * SQL as it stands: the pattern lets none end a string or a statement. It does not exclude reserved
 * words, which would need quoting; a live test holds every shipped name to `quote_ident`.
 */
export const SHIM_OBJECT_PATTERN =
  "^[a-z_][a-z0-9_]*(\\.[a-z_][a-z0-9_]*)?(\\(([a-z_][a-z0-9_.]*(,[a-z_][a-z0-9_.]*)*)?\\))?$";

const IDENTIFIER = "[a-z_][a-z0-9_]*";
const TYPE = "[a-z_][a-z0-9_.]*";

/** The shape a name of each kind takes, within `SHIM_OBJECT_PATTERN`. */
export const SHIM_NAME_SHAPES: Record<ShimObjectKind, string> = {
  role: `^${IDENTIFIER}$`,
  schema: `^${IDENTIFIER}$`,
  function: `^${IDENTIFIER}\\.${IDENTIFIER}\\((${TYPE}(,${TYPE})*)?\\)$`,
  table: `^${IDENTIFIER}\\.${IDENTIFIER}$`,
};

export interface ShimObject {
  kind: ShimObjectKind;
  name: string;
}

export interface Shim {
  id: string;
  /** Raised when the behaviour of one of its objects changes. */
  version: number;
  title: string;
  stage: ShimStage;
  /** Ids of shims listed earlier; a requirement on a shim is also met by a variant of it. */
  requires: string[];
  /** The shim this one is an alternative to; only such shims may create the same object. */
  variant_of: string | null;
  /** The ids of the rules whose findings the shim answers. */
  answers: string[];
  /** The ids of rules whose findings select the shim although it does not answer them. */
  asked_by?: string[];
  /** In creation order; empty when the statements are generated, one set for each table. */
  objects: ShimObject[];
}

/** The document of `data/shims/index.yaml`. */
export interface ShimIndex {
  schema_version: 1;
  /** In apply order. */
  shims: Shim[];
}

/** Why something a database depends on is not written into the user table. */
export const SHIM_OMISSION_REASONS = [
  "type-not-built-in",
  "type-not-recorded",
  "name-not-usable",
  "definition-not-read",
  "column-not-covered",
  "too-many-columns",
  "managed-schema",
] as const;
export type ShimOmissionReason = (typeof SHIM_OMISSION_REASONS)[number];

/** What selected a shim. It holds no name of the scanned database. */
export interface ShimBecause {
  /** The ids of the rules whose findings it answers or is asked for by, sorted. */
  rules: string[];
  /** How many recorded dependencies of the database's own objects it serves. */
  dependencies: number;
  /** The ids of the selected shims that require it, sorted. */
  required_by: string[];
}

export interface ShimOmissions {
  /** Columns of the user table that are not written. */
  columns: { name: string; type: string | null; reason: ShimOmissionReason }[];
  /** Foreign keys to the user table whose referenced columns get no unique constraint. */
  keys: {
    schema: string;
    table: string;
    constraint: string;
    /** The referenced columns; empty when the definition could not be read. */
    columns: string[];
    reason: ShimOmissionReason;
  }[];
}

/** The document `nightwell shims` writes as `index.json`. */
export interface ShimOutput {
  schema_version: 1;
  tool: { name: "nightwell"; version: string };
  /** In apply order. */
  shims: {
    id: string;
    version: number;
    title: string;
    stage: ShimStage;
    apply: string;
    remove: string;
    because: ShimBecause;
  }[];
  omitted: ShimOmissions;
  coverage_complete: boolean;
}
