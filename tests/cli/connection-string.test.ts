import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { UNKNOWN_COMMAND } from "../../src/cli/args.ts";
import { urlFor } from "../proofs/live.ts";
import { capture, fakeCollector } from "./harness.ts";
import { urlForms, urlSlots } from "./url-slots.ts";

// R9: a connection string typed into any argument is never echoed. The password is random, so it is
// no fixed value in this file.
const url = urlFor("nw_canary_user", `pw${randomBytes(9).toString("hex")}`);

// The slots are built again in each test: their files live in a temporary directory that is removed
// after every test. This call only gives the names.
test.each(urlSlots(url).map(({ slot }) => slot))(
  "a connection string in %s reaches neither standard output nor standard error",
  async (name) => {
    const found = urlSlots(url).find(({ slot }) => slot === name);
    if (found === undefined) throw new Error(`no slot named ${name}`);
    const { argv, reaches, env = {} } = found;
    const { out, err } = await capture(argv, { api: fakeCollector().api, env });
    // Standard error shows the message for the argument under test, not an earlier failure.
    expect(err).toContain(reaches);
    for (const form of urlForms(url)) {
      expect(out.includes(form), "standard output holds a form of the string").toBe(false);
      expect(err.includes(form), "standard error holds a form of the string").toBe(false);
    }
  },
);

test("a path that is a connection string is shown as a placeholder, an ordinary path is quoted", async () => {
  expect((await capture(["render", url])).err).toContain("<a connection string>");
  expect((await capture(["render", "https://u:p@example.test/x"])).err).toContain(
    "<a connection string>",
  );
  expect((await capture(["render", "host=h user=u password=s3cret"])).err).toContain(
    "<a connection string>",
  );
  expect((await capture(["render", "postgresql:user@h/db"])).err).toContain(
    "<a connection string>",
  );
  // Glued to a word before it, the string is still hidden: only the scheme is left to find it by.
  for (const glued of ["x_postgresql://h/db", "xpostgresql://h/db"]) {
    expect((await capture(["render", glued])).err).toContain("<a connection string>");
  }
  expect((await capture(["render", "nope.json"])).err).toContain('"nope.json"');
  expect((await capture(["nope"])).err).toContain(UNKNOWN_COMMAND);
});
