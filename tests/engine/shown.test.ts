import { describe, expect, test } from "vitest";
import { loadCodePack } from "../../src/engine/pack.ts";
import { mayBeShown } from "../../src/engine/shown.ts";

const keyShapes = loadCodePack().code.key_shapes;

// R9: what a reason of a directive or of the configuration may say.
describe("which reasons may be shown", () => {
  test.each([
    "Reviewed 2026-12-24; the table holds no personal data.",
    "Rotated the publishable key, see ticket 42.",
    "See https://example.com/docs/keys",
    "Ask owner@example.com",
    "git@github.com:x/y.git is the mirror",
    "token: rotated by the platform team",
    "a eyJ key",
  ])("accepted: %s", (reason) => {
    expect(mayBeShown(reason, keyShapes)).toBe(true);
  });

  test.each([
    "moves to sb_publishable_ keys",
    "no sb_secret_ key is in the repository",
    "ssh://git@github.com/x",
    "See https://owner@example.com/docs",
    "password=hunter2",
    "reset password = by hand",
  ])("refused: %s", (reason) => {
    expect(mayBeShown(reason, keyShapes)).toBe(false);
  });
});
