// Offline: a live run that cannot reach the fixture fails; it does not skip.
import { describe, expect, test } from "vitest";
import { liveOnMajor } from "./running-major.ts";

const UNREACHABLE = "postgresql://x@127.0.0.1:1/x";

describe("liveOnMajor", () => {
  test("rejects when live and the fixture is unreachable", async () => {
    await expect(liveOnMajor(17, UNREACHABLE, true)).rejects.toThrow();
  });

  test("skips without connecting when not live", async () => {
    expect(await liveOnMajor(17, UNREACHABLE, false)).toBe(false);
  });
});
