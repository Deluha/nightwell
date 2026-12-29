// The shims that ship with the package: the index and the SQL it names. Never read from elsewhere.
import { fileURLToPath } from "node:url";
import { decode, readPackFile } from "../engine/pack.ts";
import { parseYaml } from "../engine/yaml.ts";
import { InputFormatError } from "../model/errors.ts";
import { SHIM_NAME_SHAPES, type Shim, type ShimIndex } from "../model/shim.ts";
import { validateDocument } from "../model/validate.ts";

const DIRECTORY = fileURLToPath(new URL("../../data/shims/", import.meta.url));
const INDEX = "index.yaml";
const SQL = { extension: ".sql", maxBytes: 256 * 1024, maxText: "256 KiB" };

export interface ShimSet {
  /** In apply order. */
  shims: Shim[];
  /** The refusals every apply and removal script starts with, with their placeholders. */
  guard: { apply: string; remove: string };
  /** For each shim id, its header and body. */
  sql: ReadonlyMap<string, string>;
  /** For each shim without objects, the statements written once for each table. */
  perTable: ReadonlyMap<string, string>;
}

function refuse(problem: string, problems: string[] = [problem]): never {
  throw new InputFormatError(`${JSON.stringify(INDEX)}: ${problem}.`, INDEX, problems);
}

/**
 * A shim requires only shims before it, or variants of them before it, and only variants of one shim
 * create the same object.
 */
function assertConsistent({ shims }: ShimIndex): void {
  const ids = new Set(shims.map((shim) => shim.id));
  const earlier = new Set<string>();
  // The ids before the current shim, and those they are variants of.
  const met = new Set<string>();
  const creators = new Map<string, string>();
  // A finding names one shim: its variants stand for it.
  const answering = new Map<string, string>();
  for (const shim of shims) {
    if (earlier.has(shim.id)) refuse(`the id ${shim.id} is listed twice`);
    const missing = shim.requires.find((id) => !met.has(id));
    if (missing !== undefined) {
      refuse(`${shim.id} requires ${missing}, which is not listed before it`);
    }
    earlier.add(shim.id);
    met.add(shim.id).add(shim.variant_of ?? shim.id);
    if (shim.variant_of !== null && (shim.variant_of === shim.id || !ids.has(shim.variant_of))) {
      refuse(`${shim.id} is a variant of ${shim.variant_of}, which is not another shim`);
    }
    for (const rule of shim.variant_of === null ? shim.answers : []) {
      if (answering.has(rule)) refuse(`the rule ${rule} is answered by two shims`);
      answering.set(rule, shim.id);
    }
    const own = new Set<string>();
    const family = shim.variant_of ?? shim.id;
    for (const { kind, name } of shim.objects) {
      const object = `${kind} ${name}`;
      if (!new RegExp(SHIM_NAME_SHAPES[kind]).test(name)) {
        refuse(`the name of the ${object} does not fit its kind`);
      }
      if (own.has(object)) refuse(`${shim.id} lists the ${object} twice`);
      own.add(object);
      if ((creators.get(object) ?? family) !== family) {
        refuse(`the ${object} is created by two shims that are not variants of each other`);
      }
      creators.set(object, family);
    }
  }
}

/** The index a document holds; throws an `InputFormatError` for any other text. */
export function parseShimIndex(text: string): ShimIndex {
  const document = parseYaml(text, INDEX);
  const problems = validateDocument("shim-index", document);
  if (problems.length > 0) refuse("it does not match the shim-index schema", problems);
  const index = document as ShimIndex;
  assertConsistent(index);
  return index;
}

/** The shipped shims; only the tests name another directory. */
export function loadShims(directory: string = DIRECTORY): ShimSet {
  const read = (file: string, kind?: typeof SQL): string =>
    decode(file, readPackFile(directory, file, kind));
  const { shims } = parseShimIndex(read(INDEX));
  return {
    shims,
    guard: { apply: read("guard.apply.sql", SQL), remove: read("guard.remove.sql", SQL) },
    sql: new Map(shims.map(({ id }) => [id, read(`${id}.sql`, SQL)])),
    perTable: new Map(
      shims
        .filter(({ objects }) => objects.length === 0)
        .map(({ id }) => {
          try {
            return [id, read(`${id}.table.sql`, SQL)];
          } catch (error) {
            if (!(error instanceof InputFormatError)) throw error;
            return refuse(`${id} lists no object, and ${id}.table.sql cannot be used`, [
              error.message,
            ]);
          }
        }),
    ),
  };
}
