// The sentences and labels that more than one form of a report says, each defined once.
import type { Severity, TieKind } from "../model/enumerations.ts";
import type { InstalledShim } from "../model/report.ts";

export const spaced = (value: string): string => value.replaceAll("-", " ");

// R11: stated in every summary and in every form of the plan.
export const STATEMENTS = [
  "A tie is a dependency, not a defect.",
  "Nightwell is not a security or performance linter.",
];

/** The statement of README.md, in full. */
export const INDEPENDENCE =
  'Not affiliated with Supabase. Nightwell is an independent project. It is not affiliated with, endorsed by or sponsored by Supabase. "Supabase" is a trademark of its owner and is used here only to describe what the tool examines.';

export const CONFIDENTIAL =
  "This report describes the project's structure; treat it as confidential.";

export const NOTE_ON_BLOCKS =
  "Severity and tie kind are two counts of the same ties; the blocks are not added together.";

// Zero counts and empty lists would read as "no ties found", so these stand in their place.
export const NOTHING_SCANNED =
  "The database was not scanned, so no ties are counted or listed. This says nothing about whether the project has any.";
export const ONLY_CODE_READ =
  "No ties are counted or listed: the database was not scanned, and no rule matched the code that was read. This says nothing about whether the project has any.";
export const ONLY_CODE_COUNTED =
  "The database was not scanned, so only ties found in the project's files are counted and listed.";

export const SEVERITY_COLUMN: Record<Severity, string> = {
  portable: "portable",
  "needs-replacement": "replacement",
  "needs-redesign": "redesign",
};
export const TIE_COLUMN: Record<TieKind, string> = {
  "postgres-extension": "extension",
  "open-source-service": "open-source",
  "hosted-platform": "hosted-only",
};
export const RESOLUTION_COLUMNS = ["by shim", "per item"];
export const SCORE_NOTES =
  "Each confidence counts an item once; tie kinds are not added together. The score is not an effort or time estimate.";

export const UNVERIFIED_TLS = "TLS certificate verification was turned off for this scan.";
export const INVENTORY_DIFFERS =
  "The platform inventory differs from this database: findings on managed-schema objects and database-level grants that the inventory does not list are capped at probable.";
export const INVENTORY_NONE =
  "No platform inventory applies to this database: objects in the managed schemas were skipped.";

// The pack's hosted reference, stated once (R11): what the rules were and were not checked against.
export const hostedReferenceLine = (value: string, show: (value: string) => string): string =>
  value === "none"
    ? "hosted reference: none (rules proven on local boots only)"
    : `hosted reference: ${show(value)}`;

export const SELF_HOSTED_UNKNOWN =
  "Some rules have self-hosted wording; the deployment is unknown, so the hosted wording is used.";

export const EXPIRED_MARKER = " (suppression expired)";

/** `scored` says whether the report carries a score, which counts these as possible. */
export const possibleTitle = (scored: boolean): string =>
  `Possible matches, by name and call shape (${scored ? "counted only as possible in the score" : "not counted above"})`;
export const EXPERIMENTAL_TITLE = "Experimental rules (shown apart and not counted above)";
export const SUPPRESSED_TITLE = "Suppressed (not listed or counted above)";

/** What an installed shim's state rests on. */
export function shimUse({ state, dependents }: InstalledShim): string {
  const count = dependents.length;
  // In use with nothing listed: another shim, an unlisted dependent, a listed object without the
  // marker or an incomplete read holds it.
  return state === "in-use" && count === 0
    ? "no dependent object is listed"
    : `${count} ${count === 1 ? "object depends" : "objects depend"} on it`;
}
