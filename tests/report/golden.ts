import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect } from "vitest";

export const UPDATE_SWITCH = "NIGHTWELL_UPDATE_GOLDEN";

/**
 * Compares text with a golden file. The file is rewritten only when NIGHTWELL_UPDATE_GOLDEN=1; a
 * missing file fails the test otherwise.
 */
export function expectGolden(path: string, actual: string): void {
  if (process.env[UPDATE_SWITCH] === "1") {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, actual);
    return;
  }
  expect(existsSync(path), `${path} is missing; regenerate with ${UPDATE_SWITCH}=1`).toBe(true);
  expect(actual).toBe(readFileSync(path, "utf8"));
}
