import type { RolePosture } from "./snapshot.ts";

const FACTS: readonly (readonly [keyof RolePosture, string])[] = [
  ["superuser", "is a superuser"],
  ["bypass_rls", "bypasses row security"],
  ["owns_user_tables", "owns user tables"],
  ["can_write", "can write to user tables"],
];

/**
 * The one sentence every output uses when the connecting role holds more than a scan needs, or null
 * when it holds nothing extra. Fixed words only: nothing from the database enters it.
 */
export function postureWarning(posture: RolePosture): string | null {
  const facts = FACTS.filter(([key]) => posture[key]).map(([, words]) => words);
  const last = facts.pop();
  if (last === undefined) return null;
  const list = facts.length === 0 ? last : `${facts.join(", ")} and ${last}`;
  return `The connecting role ${list}; a least-privilege role is in sql/scanner-role.sql.`;
}
