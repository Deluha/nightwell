import { isExpired, suppressionMatches, type Suppression } from "../model/config.ts";
import type { Finding } from "../model/finding.ts";

/**
 * Marks each finding the first matching suppression covers. A finding is never removed: the report
 * holds every finding, and a suppression whose day has passed marks it `expired`.
 */
export function suppress(
  findings: readonly Finding[],
  suppressions: readonly Suppression[],
  today: string,
): Finding[] {
  if (suppressions.length === 0) return [...findings];
  return findings.map((finding) => {
    const found = suppressions.find((suppression) => suppressionMatches(suppression, finding));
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
