// The single home of the session hooks' output cap: a long failure listing would
// flood the session's context, so every hook passes its text through capLines.

export const MAX_LINES = 60;

/**
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
export function capLines(text, max = MAX_LINES) {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length <= max) return text;
  const omitted = lines.length - max;
  return [
    ...lines.slice(0, max),
    `… ${omitted} more line(s) omitted; run the command yourself for the rest`,
  ].join("\n");
}
