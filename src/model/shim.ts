/** `before-schema` shims are applied before the schema is loaded, `after-schema` shims after it. */
export const SHIM_STAGES = ["before-schema", "after-schema"] as const;
export type ShimStage = (typeof SHIM_STAGES)[number];

export const SHIM_OBJECT_KINDS = ["role", "schema", "function", "table"] as const;
export type ShimObjectKind = (typeof SHIM_OBJECT_KINDS)[number];

export const SHIM_ID_PATTERN = "^[a-z0-9-]+$";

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
  /** In creation order; empty when the statements are generated, one set for each table. */
  objects: ShimObject[];
}

/** The document of `data/shims/index.yaml`. */
export interface ShimIndex {
  schema_version: 1;
  /** In apply order. */
  shims: Shim[];
}
