// The apply and removal scripts of one shim. Every name comes from the shipped index.
import { InputFormatError } from "../model/errors.ts";
import type { Shim } from "../model/shim.ts";
import type { ShimSet } from "./load.ts";

export interface ShimScripts {
  apply: string;
  remove: string;
}

const PLACEHOLDER = /@\w*@/;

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

function filled(template: string, { id, objects }: Shim): string {
  const values = objects.map(({ kind, name }) => `('${kind}', '${name}')`).join(",\n      ");
  const text = template.replaceAll("@objects@", () => values).replaceAll("@id@", () => id);
  if (PLACEHOLDER.test(text)) refuse(id, "a placeholder is left unreplaced");
  return text;
}

function script(parts: readonly string[]): string {
  return `${parts.map((part) => part.trim()).join("\n\n")}\n`;
}

function removalHeader({ id, version, title }: Shim): string {
  return [
    `-- Removes Nightwell shim ${id}, version ${version} (${title}).`,
    "-- Refuses, changing nothing, when an object is not this shim's own or something depends on one.",
    "-- A membership in one of its roles, or one that such a role holds in a role outside the shim, counts",
    "-- as a dependent, the running role's own included; memberships between the shim's own roles do not.",
    "-- PostgreSQL does not track calls inside function bodies held as text, so those are not listed.",
    "-- It authenticates nobody, stores no file and delivers no message.",
    "-- Run with: psql -v ON_ERROR_STOP=1 -f <file>",
    "-- Tested as a superuser on PostgreSQL 17 only.",
  ].join("\n");
}

export function emitShim({ shims, guard, sql }: ShimSet, id: string): ShimScripts {
  const shim = shims.find((one) => one.id === id);
  const text = sql.get(id);
  if (shim === undefined || text === undefined) refuse(id, "no such shim");
  const { header, body } = split(text);
  const markers = shim.objects.map(
    ({ kind, name }) => `comment on ${kind} ${name} is 'nightwell-shim:${id}:${shim.version}';`,
  );
  const drops = shim.objects.toReversed().map(({ kind, name }) => {
    // DROP ROLE takes no RESTRICT; it fails on its own while anything depends on the role.
    const restrict = kind === "role" ? "" : " restrict";
    return `drop ${kind} if exists ${name}${restrict};`;
  });
  return {
    apply: script([
      header,
      "begin;",
      filled(guard.apply, shim),
      filled(body, shim),
      markers.join("\n"),
      "commit;",
    ]),
    remove: script([
      removalHeader(shim),
      "begin;",
      filled(guard.remove, shim),
      drops.join("\n"),
      "commit;",
    ]),
  };
}
