// The apply and removal scripts of one shim. Object names come from the shipped index; the names of a
// scanned database are only ever written as quoted identifiers, and its types come from a list.
import { createHash } from "node:crypto";
import { compareText } from "../model/canonical.ts";
import { InputFormatError } from "../model/errors.ts";
import { SHIM_KEY_PREFIX, type Shim } from "../model/shim.ts";
import type { ShimSet } from "./load.ts";
import { builtInType, canBeUnique, quoteIdentifier, quoteLiteral } from "./sql.ts";

/** What the scripts of some shims are generated from. */
export interface ShimInputs {
  /** The recorded columns of the user table, each type as `format_type` prints it. */
  userColumns: { name: string; type: string }[];
  /** For each foreign key to the user table, the columns it references. */
  userKeys: string[][];
  /** The tables that get the per-table statements. */
  policyTables: { schema: string; name: string }[];
}

export interface ShimScripts {
  apply: string;
  remove: string;
  /**
   * What was left out of the user table: the columns whose type is not in the list, and the keys that
   * get no unique constraint because they name a column the table does not get or one whose type no
   * unique constraint covers, or have more columns than an index takes.
   */
  omitted: { columns: string[]; keys: string[][] };
}

const PLACEHOLDER = /@\w*@/g;

function refuse(id: string, problem: string): never {
  throw new InputFormatError(`Shim ${JSON.stringify(id)}: ${problem}.`, null, [problem]);
}

/** The leading comment lines of a shim's file, and what follows them. */
function split(text: string): { header: string; body: string } {
  const lines = text.split("\n");
  const end = lines.findIndex((line) => !line.startsWith("--"));
  const at = end === -1 ? lines.length : end;
  return { header: lines.slice(0, at).join("\n"), body: lines.slice(at).join("\n") };
}

/** One pass over a shipped template: what is substituted is never scanned again. */
function filled(template: string, id: string, values: Record<string, () => string>): string {
  return template.replace(PLACEHOLDER, (placeholder) => {
    const value = Object.hasOwn(values, placeholder) ? values[placeholder] : undefined;
    if (value === undefined) refuse(id, "a placeholder is left unreplaced");
    return value();
  });
}

/** The names PostgreSQL gives the columns every table has. */
const SYSTEM_COLUMNS = new Set(["cmax", "cmin", "ctid", "tableoid", "xmax", "xmin"]);

/** The most columns PostgreSQL takes in one index. */
export const MAX_KEY_COLUMNS = 32;

function columnName(id: string, name: string): string {
  if (SYSTEM_COLUMNS.has(name)) refuse(id, `a column has the system column name ${name}`);
  return quoteIdentifier(name, id);
}

/** Whether the scripts take a column of this name. */
export function usableColumn(name: string): boolean {
  try {
    columnName("", name);
    return true;
  } catch (error) {
    if (error instanceof InputFormatError) return false;
    throw error;
  }
}

/**
 * The lines of the given columns, sorted by name, then one unique constraint for each set of referenced
 * columns other than `id`, in the order of the sorted sets. A key keeps its first column order.
 */
function userTable(
  id: string,
  { userColumns, userKeys }: ShimInputs,
): { lines: string; omitted: ShimScripts["omitted"] } {
  const omitted: ShimScripts["omitted"] = { columns: [], keys: [] };
  const given = new Set<string>();
  const keyable = new Set(["id"]);
  let lines = "";
  for (const { name, type } of userColumns.toSorted((a, b) => compareText(a.name, b.name))) {
    const quoted = columnName(id, name);
    if (given.has(name)) refuse(id, "a column is given twice");
    given.add(name);
    if (name === "id") continue;
    const written = builtInType(type);
    if (written === null) omitted.columns.push(name);
    else {
      if (canBeUnique(type)) keyable.add(name);
      lines += `,\n  ${quoted} ${written}`;
    }
  }

  const keys = new Map<string, string[]>();
  for (const key of userKeys) {
    for (const name of key) columnName(id, name);
    if (key.length === 0) refuse(id, "a key names no column");
    if (new Set(key).size < key.length) refuse(id, "a key names a column twice");
    const set = JSON.stringify(key.toSorted(compareText));
    if (set !== JSON.stringify(["id"]) && !keys.has(set)) keys.set(set, key);
  }
  let number = 0;
  for (const [, key] of [...keys].toSorted(([a], [b]) => compareText(a, b))) {
    if (key.length > MAX_KEY_COLUMNS || !key.every((name) => keyable.has(name))) {
      omitted.keys.push([...key]);
    } else {
      number += 1;
      const names = key.map((name) => quoteIdentifier(name, id)).join(", ");
      lines += `,\n  constraint ${SHIM_KEY_PREFIX}${number} unique (${names})`;
    }
  }
  return { lines, omitted };
}

/** A row of schema, name and body hash for each function of the shims this one requires. */
function functionBodies({ shims, sql }: ShimSet, { id, requires }: Shim): string {
  const rows = requires.flatMap((required) => {
    const objects = shims.find((one) => one.id === required)?.objects ?? [];
    return objects
      .filter(({ kind }) => kind === "function")
      .map(({ name }) => {
        const [schema = "", own = ""] = name.slice(0, name.indexOf("(")).split(".");
        // The index admits only identifier characters here, none of which is special to the pattern.
        const definition = new RegExp(
          `^create or replace function ${schema}\\.${own}\\(\\)[^$]*?as (\\$\\w*\\$)([\\s\\S]*?)\\1`,
          "m",
        ).exec(sql.get(required) ?? "");
        const body = definition?.[2];
        if (body === undefined) refuse(id, `the body of ${name} is not found`);
        const hash = createHash("sha256").update(body, "utf8").digest("hex");
        return `('${schema}', '${own}', '${hash}')`;
      });
  });
  return rows.join(",\n      ");
}

/** A dollar-quoting tag that the text to be quoted does not hold, so a name cannot end the block. */
function dollarTag(content: string): string {
  let tag = "$nightwell_table$";
  for (let n = 1; content.includes(tag); n += 1) tag = `$nightwell_table_${String(n)}$`;
  return tag;
}

function script(parts: readonly string[]): string {
  return `${parts.map((part) => part.trim()).join("\n\n")}\n`;
}

function removalHeader({ id, version, title, objects }: Shim): string {
  const refusals =
    objects.length === 0
      ? [
          "-- Refuses, changing nothing, when a policy of the name it creates is not this shim's own.",
          "-- Drops every policy of its own, on any table.",
        ]
      : [
          "-- Refuses, changing nothing, when an object is not this shim's own, something depends on one or",
          "-- a stand-in table holds rows.",
          "-- A membership in one of its roles, or one that such a role holds in a role outside the shim,",
          "-- counts as a dependent, the running role's own included; memberships between the shim's own",
          "-- roles do not.",
          "-- PostgreSQL does not track calls inside function bodies held as text, so those are not listed.",
        ];
  return [
    `-- Removes Nightwell shim ${id}, version ${version} (${title}).`,
    ...refusals,
    "-- It authenticates nobody, stores no file and delivers no message.",
    "-- Run as a superuser.",
    "-- Run with: psql -v ON_ERROR_STOP=1 -f <file>",
    "-- Tested as a superuser on PostgreSQL 17 only.",
  ].join("\n");
}

export function emitShim(
  set: ShimSet,
  id: string,
  inputs: ShimInputs = { userColumns: [], userKeys: [], policyTables: [] },
): ShimScripts {
  const { shims, guard, sql, perTable } = set;
  const shim = shims.find((one) => one.id === id);
  const text = sql.get(id);
  if (shim === undefined || text === undefined) refuse(id, "no such shim");
  const { header, body } = split(text);
  let omitted: ShimScripts["omitted"] = { columns: [], keys: [] };
  const values = {
    "@id@": () => id,
    "@version@": () => String(shim.version),
    "@objects@": () =>
      shim.objects.map(({ kind, name }) => `('${kind}', '${name}')`).join(",\n      "),
    "@columns@": () => {
      const user = userTable(id, inputs);
      omitted = user.omitted;
      return user.lines;
    },
    "@function_bodies@": () => functionBodies(set, shim),
  };
  const remove = (parts: string[]): string =>
    script([removalHeader(shim), "begin;", ...parts, "commit;"]);

  // A shim without objects is generated: its own guard, then its statements for each table.
  if (shim.objects.length === 0) {
    const statements = perTable.get(id);
    if (statements === undefined) refuse(id, "no statements for a table");
    const tables = new Set(
      inputs.policyTables
        .toSorted((a, b) => compareText(a.schema, b.schema) || compareText(a.name, b.name))
        .map((table) => `${quoteIdentifier(table.schema, id)}.${quoteIdentifier(table.name, id)}`),
    );
    if (tables.size === 0) refuse(id, "no table is given");
    const each = [...tables].map((table) =>
      filled(statements, id, {
        ...values,
        "@table@": () => table,
        "@name@": () => quoteLiteral(table),
        "@tag@": () => dollarTag(table),
      }).trim(),
    );
    const own = filled(body, id, values);
    return {
      apply: script([header, "begin;", own, each.join("\n"), "commit;"]),
      remove: remove([own]),
      omitted,
    };
  }

  const markers = shim.objects.map(
    ({ kind, name }) => `comment on ${kind} ${name} is 'nightwell-shim:${id}:${shim.version}';`,
  );
  const drops = shim.objects.toReversed().map(({ kind, name }) => {
    // DROP ROLE takes no RESTRICT; it fails on its own while anything depends on the role.
    const restrict = kind === "role" ? "" : " restrict";
    return `drop ${kind} if exists ${name}${restrict};`;
  });
  const apply = script([
    header,
    "begin;",
    filled(guard.apply, id, values),
    filled(body, id, values),
    markers.join("\n"),
    "commit;",
  ]);
  return { apply, remove: remove([filled(guard.remove, id, values), drops.join("\n")]), omitted };
}
