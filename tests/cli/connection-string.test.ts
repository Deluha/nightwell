import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { urlFor } from "../proofs/live.ts";
import { capture, fakeCollector } from "./harness.ts";
import { urlForms, urlSlots } from "./url-slots.ts";

// R9: a connection string typed into any argument is never echoed. The password is random, so it is
// no fixed value in this file.
const url = urlFor("nw_canary_user", `pw${randomBytes(9).toString("hex")}`);

test.each(urlSlots(url).map(({ slot, argv }) => [slot, argv] as const))(
  "a connection string in %s reaches neither standard output nor standard error",
  async (_, argv) => {
    const { out, err } = await capture(argv, { api: fakeCollector().api });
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
  expect((await capture(["render", "nope.json"])).err).toContain('"nope.json"');
  expect((await capture(["nope"])).err).toContain("Unknown command.");
});
