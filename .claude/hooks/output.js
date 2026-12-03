// The single home of the session hooks' shared definitions: the output cap (a long failure
// listing would flood the session's context, so every hook passes its text through capLines),
// the checker list that stop-check runs, and the git variables it strips from its environment.

export const CHECKERS = ["check-conventions", "check-guidance-integrity", "check-docs-sync"];
export const GIT_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"];

const MAX_LINES = 60;

/**
 * Keeps the first MAX_LINES lines and names how many were left out.
 * @param {string} text
 * @returns {string}
 */
export function capLines(text) {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length <= MAX_LINES) return text;
  const omitted = lines.length - MAX_LINES;
  return [
    ...lines.slice(0, MAX_LINES),
    `… ${omitted} more line(s) omitted; run the command yourself for the rest`,
  ].join("\n");
}
