// How a value read from a scanned database is written into a shim script.
import { InputFormatError } from "../model/errors.ts";

function refuse(shim: string, problem: string): never {
  throw new InputFormatError(`Shim ${JSON.stringify(shim)}: ${problem}.`, null, [problem]);
}

/** PostgreSQL cuts a longer identifier short, so two of them can become one. */
const MAX_IDENTIFIER_BYTES = 63;

/**
 * A quoted identifier, whatever characters the name holds. NUL and the empty name have no such form,
 * and a name over 63 bytes would not be kept as it is. A refusal names the shim and not the name.
 */
export function quoteIdentifier(name: string, shim: string): string {
  if (name === "" || name.includes("\u0000")) {
    refuse(shim, "a name is empty or holds a NUL character");
  }
  if (Buffer.byteLength(name, "utf8") > MAX_IDENTIFIER_BYTES) {
    refuse(shim, "a name is over 63 bytes");
  }
  return `"${name.replaceAll('"', '""')}"`;
}

/** A string literal, read the same whatever `standard_conforming_strings` is set to. */
export function quoteLiteral(value: string): string {
  const quoted = value.replaceAll("'", "''");
  return quoted.includes("\\") ? `E'${quoted.replaceAll("\\", "\\\\")}'` : `'${quoted}'`;
}

/**
 * The built-in column types a stand-in takes: the printed name, the name in `pg_catalog`, and false
 * when the type has no default btree operator class, so no unique constraint covers it or its array.
 */
const TYPES = new Map(
  (
    [
      ["bigint", "int8"],
      ["bit", "bit"],
      ["bit varying", "varbit"],
      ["boolean", "bool"],
      ["bytea", "bytea"],
      ["character", "bpchar"],
      ["character varying", "varchar"],
      ["cidr", "cidr"],
      ["date", "date"],
      ["double precision", "float8"],
      ["inet", "inet"],
      ["integer", "int4"],
      ["interval", "interval"],
      ["json", "json", false],
      ["jsonb", "jsonb"],
      ["macaddr", "macaddr"],
      ["macaddr8", "macaddr8"],
      ["money", "money"],
      ["name", "name"],
      ["numeric", "numeric"],
      ["oid", "oid"],
      ["real", "float4"],
      ["smallint", "int2"],
      ["text", "text"],
      ["time without time zone", "time"],
      ["time with time zone", "timetz"],
      ["timestamp without time zone", "timestamp"],
      ["timestamp with time zone", "timestamptz"],
      ["uuid", "uuid"],
      ["xml", "xml", false],
    ] as [printed: string, name: string, keyable?: boolean][]
  ).map(([printed, name, keyable = true]) => [printed, { name, keyable }]),
);

/** A length, or a precision and a scale, wherever the printed name puts it. */
const MODIFIER = /\(\d+(?:,-?\d+)?\)/;

function listed(printed: string) {
  const array = printed.endsWith("[]");
  const element = (array ? printed.slice(0, -2) : printed).replace(MODIFIER, "");
  return { array, type: TYPES.get(element) };
}

/**
 * The type to write for a type as `format_type` prints it, without length or precision, or null when
 * it is not in the list. The result comes from the list: the given text is never written out.
 */
export function builtInType(printed: string): string | null {
  const { array, type } = listed(printed);
  return type === undefined ? null : `pg_catalog.${type.name}${array ? "[]" : ""}`;
}

/** The printed name of a built-in type given as `pg_catalog.name`, or the given text when unlisted. */
export function printedType(qualified: string): string {
  const name = qualified.replace(/^pg_catalog\./, "");
  return [...TYPES].find(([, type]) => type.name === name)?.[0] ?? qualified;
}

/**
 * The arguments of a signature, each a type, or `name type` as the routine list writes it: split at
 * the commas outside quotes and parentheses.
 */
function argumentList(text: string): string[] {
  const parts: string[] = [];
  let [quoted, depth, from] = [false, 0, 0];
  for (let at = 0; at < text.length; at++) {
    const one = text[at];
    if (one === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (one === "(") depth++;
    else if (one === ")") depth--;
    else if (one === "," && depth === 0) {
      parts.push(text.slice(from, at).trim());
      from = at + 1;
    }
  }
  return text === "" ? [] : [...parts, text.slice(from).trim()];
}

/**
 * Whether two argument lists name the same types. `listed` may name its arguments and mark their
 * modes, as the routine list does; its `OUT` arguments are no part of the identity. `types` holds
 * types alone, printed or in `pg_catalog`, as a dependency, a comment's identity and the shim index
 * do. An unnamed type of several words reads like a name and a type of its last words.
 */
export function sameArguments(listed: string, types: string): boolean {
  const given = argumentList(listed).filter((one) => !one.startsWith("OUT "));
  const wanted = argumentList(types).map((one) => printedType(one).replace(/^pg_catalog\./, ""));
  return (
    given.length === wanted.length &&
    wanted.every((type, at) => given[at] === type || given[at]?.endsWith(` ${type}`) === true)
  );
}

/** A signature `name(arguments)` in its two parts, or null for a name without one. */
function parts(signature: string): { name: string; args: string } | null {
  const open = signature.indexOf("(");
  if (open < 0 || !signature.endsWith(")")) return null;
  return { name: signature.slice(0, open), args: signature.slice(open + 1, -1) };
}

/** `sameArguments` for two signatures written `name(arguments)`; other names must be equal. */
export function sameSignature(listed: string, types: string): boolean {
  const one = parts(listed);
  const other = parts(types);
  if (one === null || other === null) return listed === types;
  return one.name === other.name && sameArguments(one.args, other.args);
}

/**
 * The signatures that share the text before their arguments, looked up by it, so that arguments are
 * compared within one name and never across a whole list.
 */
export function byName(signatures: Iterable<string>): (like: string) => readonly string[] {
  const name = (signature: string): string => signature.split("(", 1)[0] ?? signature;
  const groups = new Map<string, string[]>();
  for (const signature of signatures) {
    const group = groups.get(name(signature));
    if (group === undefined) groups.set(name(signature), [signature]);
    else group.push(signature);
  }
  return (like) => groups.get(name(like)) ?? [];
}

/** Whether a unique constraint can cover a column of this type. False for a type not in the list. */
export function canBeUnique(printed: string): boolean {
  return listed(printed).type?.keyable ?? false;
}
