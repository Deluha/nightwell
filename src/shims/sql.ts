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

/** An argument the routine list marks as output only, which is no part of a function's identity. */
const isOut = (argument: string): boolean => argument.startsWith("OUT ");

/** The built-in types printed with several words, the longest first, each also as an array. */
const SEVERAL_WORDS = [...TYPES.keys()]
  .filter((printed) => printed.includes(" "))
  .flatMap((printed) => [printed, `${printed}[]`])
  .sort((a, b) => b.length - a.length);

/** What follows the last space outside quotes. */
function lastWord(text: string): string {
  let [quoted, from] = [false, 0];
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '"') quoted = !quoted;
    else if (!quoted && text[at] === " ") from = at + 1;
  }
  return text.slice(from);
}

/** Whether the text ends with these words, after a space outside quotes or as a whole. */
function endsWithWords(text: string, words: string): boolean {
  if (text === words) return true;
  if (!text.endsWith(` ${words}`)) return false;
  // An odd number of quotes before the space puts it inside a quoted name.
  return text.slice(0, -words.length).split('"').length % 2 === 1;
}

/**
 * The type of an argument, written `[mode] [name] type` or as a type alone, printed or in `pg_catalog`.
 * An unnamed type of several words reads like a name and a type, so the known ones are tried first.
 */
function canonicalType(argument: string): string {
  const type = SEVERAL_WORDS.find((words) => endsWithWords(argument, words)) ?? lastWord(argument);
  if (!type.startsWith("pg_catalog.")) return type;
  const array = type.endsWith("[]") ? "[]" : "";
  const element = type.slice(0, type.length - array.length);
  return `${printedType(element).replace(/^pg_catalog\./, "")}${array}`;
}

/** A signature `name(arguments)` in its two parts, or null for a name without one. */
function parts(signature: string): { name: string; args: string } | null {
  const open = signature.indexOf("(");
  if (open < 0 || !signature.endsWith(")")) return null;
  return { name: signature.slice(0, open), args: signature.slice(open + 1, -1) };
}

/**
 * One text for all the ways a signature `name(arguments)` is written: the routine list names arguments
 * and marks their modes; a dependency, a comment's identity and the shim index hold types alone. Any
 * other text is its own key. A key of the first kind has that form itself, so it is no other text's.
 */
export function signatureKey(signature: string): string {
  const split = parts(signature);
  if (split === null) return signature;
  const types = argumentList(split.args)
    .filter((argument) => !isOut(argument))
    .map(canonicalType);
  return `(${JSON.stringify([split.name, ...types])})`;
}

/** Whether two signatures name the same function; other names must be equal. */
export function sameSignature(one: string, other: string): boolean {
  return signatureKey(one) === signatureKey(other);
}

/** Whether a unique constraint can cover a column of this type. False for a type not in the list. */
export function canBeUnique(printed: string): boolean {
  return listed(printed).type?.keyable ?? false;
}
