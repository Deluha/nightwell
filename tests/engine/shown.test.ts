import { describe, expect, test } from "vitest";
import { loadCodePack } from "../../src/engine/pack.ts";
import { mayBeShown, shownText } from "../../src/engine/shown.ts";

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

// R9: a target is a name; a person's address in one is personal data.
describe("which targets may be shown", () => {
  test.each([
    "owner@example.com",
    "room:first.last+tag@mail.example.co.uk",
    "inbox-o'neil@example.org-42",
    "jos\u00e9@ex\u00e4mple.de",
  ])("an address is not: %s", (text) => {
    expect(shownText(text, keyShapes)).toBeNull();
  });

  test.each([
    "a@b",
    "@scope/pkg",
    "npm:@scope/pkg.js",
    "x@1.2.3",
    "a@.com",
    "@example.com",
    "a @b.co",
  ])("a near miss is: %s", (text) => {
    expect(shownText(text, keyShapes)).toBe(text);
  });

  test("long hostile text is judged at once", () => {
    const hostile = ["a@".repeat(64), `a@${"b.".repeat(60)}1`, `a@${"-".repeat(126)}`];
    for (const text of hostile) expect(shownText(text, keyShapes)).toBe(text);
    expect(shownText("a@b.".repeat(100_000), keyShapes)).toBeNull();
  });
});
