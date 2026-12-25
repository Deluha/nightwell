import { buildSchemas, type SchemaName } from "./schemas.ts";

type Json = Record<string, unknown>;

export interface ValidateOptions {
  /** Deepest value nesting that is checked; deeper values are a problem, not a stack overflow. */
  maxDepth?: number;
  maxProblems?: number;
}

export const DEFAULT_MAX_DEPTH = 64;
export const DEFAULT_MAX_PROBLEMS = 100;
// A schema reference chain that does not descend into the value ends here.
const MAX_SCHEMA_HOPS = 64;
const MAX_POINTER_SEGMENT = 64;
const CUT = "...";

// Every keyword the generated schemas use. Anything else is a bug in the schema, so it fails closed.
const ANNOTATIONS: ReadonlySet<string> = new Set(["$schema", "$id", "$defs"]);
const KEYWORDS: ReadonlySet<string> = new Set([
  ...ANNOTATIONS,
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "pattern",
  "minItems",
  "minimum",
  "$ref",
  "oneOf",
  "anyOf",
  "if",
  "then",
  "else",
]);

const patterns = new Map<string, RegExp>();
const vetted = new WeakSet<object>();

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pattern(source: string): RegExp {
  let held = patterns.get(source);
  if (held === undefined) {
    // Patterns come only from the generated schemas, never from a document.
    held = new RegExp(source, "u");
    patterns.set(source, held);
  }
  return held;
}

function subschemas(schema: Json): unknown[] {
  const found: unknown[] = [];
  for (const key of ["items", "if", "then", "else"]) {
    if (key in schema) found.push(schema[key]);
  }
  for (const key of ["oneOf", "anyOf"]) {
    const list = schema[key];
    if (Array.isArray(list)) found.push(...(list as unknown[]));
  }
  for (const key of ["properties", "$defs"]) {
    const map = schema[key];
    if (isObject(map)) found.push(...Object.values(map));
  }
  return found;
}

function vet(schema: unknown): void {
  if (!isObject(schema)) throw new Error("validate: a schema must be an object");
  if (vetted.has(schema)) return;
  vetted.add(schema);
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) throw new Error(`validate: unsupported schema keyword "${key}"`);
  }
  if ("additionalProperties" in schema && schema["additionalProperties"] !== false) {
    throw new Error("validate: additionalProperties is supported only as false");
  }
  for (const sub of subschemas(schema)) vet(sub);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function hasType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => equal(item, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]))
    );
  }
  return false;
}

function segment(key: string): string {
  const cut = key.length > MAX_POINTER_SEGMENT ? `${key.slice(0, MAX_POINTER_SEGMENT)}${CUT}` : key;
  return cut.replaceAll("~", "~0").replaceAll("/", "~1");
}

/**
 * The text of a problem with the escaping of `segment` undone; null where a key in it may have been
 * cut, since what was cut off cannot be judged.
 */
export function unescapedProblem(problem: string): string | null {
  if (problem.includes(CUT)) return null;
  return problem.replaceAll("~1", "/").replaceAll("~0", "~");
}

class Run {
  readonly root: Json;
  readonly maxDepth: number;
  readonly maxProblems: number;
  readonly problems: string[] = [];

  constructor(root: Json, maxDepth: number, maxProblems: number) {
    this.root = root;
    this.maxDepth = maxDepth;
    this.maxProblems = maxProblems;
  }

  /** Checks a value against a subschema, adding to `out`. */
  check(schema: unknown, value: unknown, at: string, depth: number, hops: number, out: string[]) {
    if (!isObject(schema) || out.length >= this.maxProblems) return;
    const fail = (message: string): void => {
      if (out.length < this.maxProblems) out.push(`${at === "" ? "/" : at}: ${message}`);
    };

    if (hops > MAX_SCHEMA_HOPS) {
      fail("schema reference chain too long");
      return;
    }
    if (depth > this.maxDepth) {
      fail("nesting too deep");
      return;
    }

    const ref = schema["$ref"];
    if (typeof ref === "string") {
      const name = /^#\/\$defs\/([A-Za-z0-9_-]+)$/.exec(ref)?.[1];
      const defs = this.root["$defs"];
      const target = name !== undefined && isObject(defs) ? defs[name] : undefined;
      if (target === undefined) throw new Error(`validate: unresolved reference "${ref}"`);
      this.check(target, value, at, depth, hops + 1, out);
    }

    const type = schema["type"];
    if (typeof type === "string" && !hasType(value, type)) {
      fail(`expected ${type}, found ${typeOf(value)}`);
      return;
    }
    if ("const" in schema && !equal(value, schema["const"])) fail("does not equal the constant");
    const allowed = schema["enum"];
    if (Array.isArray(allowed) && !allowed.some((entry) => equal(entry, value))) {
      fail("is not one of the allowed values");
    }
    if (typeof value === "string" && typeof schema["pattern"] === "string") {
      if (!pattern(schema["pattern"]).test(value)) fail("does not match the required pattern");
    }
    if (
      typeof value === "number" &&
      typeof schema["minimum"] === "number" &&
      value < schema["minimum"]
    ) {
      fail(`is below the minimum ${String(schema["minimum"])}`);
    }
    if (Array.isArray(value)) this.checkArray(schema, value, at, depth, out, fail);
    if (isObject(value)) this.checkObject(schema, value, at, depth, out, fail);
    this.checkCombinators(schema, value, at, depth, hops, out, fail);
  }

  private checkArray(
    schema: Json,
    value: unknown[],
    at: string,
    depth: number,
    out: string[],
    fail: (message: string) => void,
  ): void {
    const min = schema["minItems"];
    if (typeof min === "number" && value.length < min) fail(`has fewer than ${min} items`);
    if (!("items" in schema)) return;
    for (let i = 0; i < value.length && out.length < this.maxProblems; i++) {
      this.check(schema["items"], value[i], `${at}/${i}`, depth + 1, 0, out);
    }
  }

  private checkObject(
    schema: Json,
    value: Json,
    at: string,
    depth: number,
    out: string[],
    fail: (message: string) => void,
  ): void {
    const required = schema["required"];
    if (Array.isArray(required)) {
      for (const key of required as string[]) {
        if (!Object.hasOwn(value, key)) fail(`missing required property "${segment(key)}"`);
      }
    }
    const properties = isObject(schema["properties"]) ? schema["properties"] : {};
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) {
        this.check(properties[key], value[key], `${at}/${segment(key)}`, depth + 1, 0, out);
      } else if (schema["additionalProperties"] === false) {
        fail(`has an unknown property "${segment(key)}"`);
      }
    }
  }

  private checkCombinators(
    schema: Json,
    value: unknown,
    at: string,
    depth: number,
    hops: number,
    out: string[],
    fail: (message: string) => void,
  ): void {
    const trial = (sub: unknown): string[] => {
      const found: string[] = [];
      this.check(sub, value, at, depth, hops + 1, found);
      return found;
    };
    const oneOf = schema["oneOf"];
    if (Array.isArray(oneOf)) {
      const trials = (oneOf as unknown[]).map(trial);
      const matching = trials.filter((found) => found.length === 0).length;
      if (matching !== 1) {
        fail(`matches ${matching} of the alternatives, expected exactly one`);
        // Alternatives that differ only in a closed shape are noise; the nearest one is the hint.
        const nearest = trials.reduce((a, b) => (b.length < a.length ? b : a), trials[0] ?? []);
        if (matching === 0) out.push(...nearest.slice(0, this.maxProblems - out.length));
      }
    }
    const anyOf = schema["anyOf"];
    if (Array.isArray(anyOf) && !(anyOf as unknown[]).some((sub) => trial(sub).length === 0)) {
      fail("matches none of the alternatives");
    }
    if ("if" in schema) {
      const branch = trial(schema["if"]).length === 0 ? schema["then"] : schema["else"];
      if (branch !== undefined) this.check(branch, value, at, depth, hops + 1, out);
    }
  }
}

/**
 * The problems a value has against a schema, as `<JSON pointer>: <message>` strings; none means it
 * is valid. Interprets only the keywords the generated schemas use and throws on any other.
 */
export function validate(schema: object, value: unknown, options: ValidateOptions = {}): string[] {
  vet(schema);
  const run = new Run(
    schema as Json,
    options.maxDepth ?? DEFAULT_MAX_DEPTH,
    options.maxProblems ?? DEFAULT_MAX_PROBLEMS,
  );
  run.check(schema, value, "", 0, 0, run.problems);
  return run.problems;
}

let built: Record<SchemaName, object> | undefined;

/** Problems of a value against one of the model's own schemas. */
export function validateDocument(name: SchemaName, value: unknown): string[] {
  // The id carries the release tag only; it plays no part in validation.
  built ??= buildSchemas("v0.0.0");
  return validate(built[name], value);
}
