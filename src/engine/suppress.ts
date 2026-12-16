import { isExpired, suppressionMatches, type Suppression } from "../model/config.ts";
import type { Finding } from "../model/finding.ts";

/**
 * Marks each finding with the first matching suppression that has not expired; only when every
 * matching one has expired, the first match is used and marks it `expired`. A finding is never
 * removed: the report holds every finding.
 */
export function suppress(
  findings: readonly Finding[],
  suppressions: readonly Suppression[],
  today: string,
): Finding[] {
  if (suppressions.length === 0) return [...findings];
  return findings.map((finding) => {
    const matching = suppressions.filter((suppression) => suppressionMatches(suppression, finding));
    const found = matching.find((suppression) => !isExpired(suppression, today)) ?? matching[0];
    if (found === undefined) return finding;
    return {
      ...finding,
      suppression: {
        reason: found.reason,
        expires: found.expires ?? null,
        expired: isExpired(found, today),
      },
    };
  });
}
