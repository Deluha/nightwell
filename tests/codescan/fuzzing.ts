import { expect } from "vitest";
import { seededRandom } from "../collect/random.ts";

export const LIMIT_MS = 2000;
// Slow CI runners need seconds for a full-size file, while a quadratic parser would need far longer.
export const FULL_SIZE_LIMIT_MS = 10_000;

/** Runs a parser and checks that it returned in time; a throw fails the test. */
export function timed<T>(run: () => T, limit = LIMIT_MS): T {
  const started = performance.now();
  const value = run();
  expect(performance.now() - started).toBeLessThan(limit);
  return value;
}

/** Random text, from random bytes and from pieces of the format. */
export function fuzzed(seed: number, pieces: readonly string[], count: number): string[] {
  const random = seededRandom(seed);
  return Array.from({ length: count }, (_, i) =>
    i % 3 === 0
      ? new TextDecoder().decode(
          Uint8Array.from({ length: Math.floor(random() * 300) }, () => Math.floor(random() * 256)),
        )
      : Array.from(
          { length: Math.floor(random() * 60) },
          () => pieces[Math.floor(random() * pieces.length)],
        ).join(""),
  );
}
