// Offline: a live run that cannot reach the fixture fails; it does not skip.
import { describe, expect, test } from "vitest";
import { isRunningMajor, liveOnMajor } from "./running-major.ts";

const UNREACHABLE = "postgresql://x@127.0.0.1:1/x";

describe("isRunningMajor", () => {
  test("throws when the running major has no variant", () => {
    expect(() => isRunningMajor(16, 17)).toThrow(/PostgreSQL 16/);
    expect(() => isRunningMajor(Number.NaN, 17)).toThrow();
  });

  test("is false on another known major and true on the same", () => {
    expect(isRunningMajor(15, 17)).toBe(false);
    expect(isRunningMajor(17, 17)).toBe(true);
  });
});

describe("liveOnMajor", () => {
  test("rejects when live and the fixture is unreachable", async () => {
    await expect(liveOnMajor(17, UNREACHABLE, true)).rejects.toThrow();
  });

  test("skips without connecting when not live", async () => {
    expect(await liveOnMajor(17, UNREACHABLE, false)).toBe(false);
  });
});
