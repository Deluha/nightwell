// The shipped steps are safe when followed in layer order: before the cut-over nothing the live
// source still uses is changed, consumed, disabled or removed.
import { describe, expect, test } from "vitest";
import { shippedPlanDefinition } from "../../src/plan/load.ts";

const { steps } = shippedPlanDefinition().steps;

function step(id: string) {
  const found = steps.find((one) => one.id === id);
  if (found === undefined) throw new Error(`no step ${id}`);
  return found;
}

describe("the text of the shipped steps", () => {
  test.each([
    ["mail-and-domains", /cut-over/i],
    ["cut-over", /DNS/],
    ["oauth-redirects", /beside/i],
    ["oauth-redirects", /one URL only|only one URL/i],
    ["oauth-redirects", /cut-over/i],
    ["key-rotation", /redirect URL/i],
    ["queues", /consumer[^.]*\b(off|stopped)\b|\bno consumer/i],
    ["queues", /final sync/i],
    ["final-sync", /waiting messages/i],
    ["final-sync", /consumers?[^.]*\boff\b[^.]*cut-over/i],
    ["cut-over", /consumer/i],
    ["interim-shims", /destination/i],
    ["api-roles", /on the destination/i],
    ["auth-functions", /destination/i],
    ["auth-functions", /source[^.]*cut-over/i],
    ["storage-objects", /leave[^.]*source/i],
    ["storage-access", /source[^.]*cut-over/i],
    ["realtime-replacement", /cut-over/i],
    ["api-layer", /source[^.]*cut-over/i],
    ["functions", /source[^.]*(keep|cut-over)/i],
    ["outbound-senders", /only at the cut-over/i],
    ["login-role-passwords", /destination/i],
    ["sessions-and-keys", /delete[^.]*destination/i],
    ["user-load", /foreign key/i],
    // Holds with --no-shims too: applying a shim is conditional on having one.
    ["schema-load", /\bif\b[^.]*shim/i],
    ["key-rotation", /except the encryption root key/i],
    ["key-rotation", /new keys before/i],
    ["verification", /trial writes/i],
    ["secrets", /only then create/i],
    ["secrets", /keep those columns' plaintext safe/i],
    ["secrets", /data that calls to pgsodium functions encrypted[^.]*read the plaintext of both/i],
    ["parallel-run", /the destination's mail, payments/i],
    ["verification", /the destination's mail, payments/i],
    ["verification", /apart from what was written since the load/i],
    ["cut-over", /live accounts, or switch them on again/i],
    ["cut-over", /jobs, webhooks and outbound requests/i],
    ["final-sync", /while rows are copied or undone/i],
    ["final-sync", /delete the rows that depend on a deleted row too/i],
    ["final-sync", /write the columns encrypted under it again/i],
    ["final-sync", /delete the kept plaintext/i],
    ["final-sync", /rows without a user/i],
    ["data-load", /switch all triggers on again, whether or not/i],
    ["data-load", /ENABLE ALWAYS|as in the data load/i],
    ["data-load", /not plaintext/i],
    ["data-load", /foreign keys are implemented as triggers/i],
    ["final-sync", /switch all triggers on again, whether or not/i],
    ["final-sync", /ENABLE ALWAYS|as in the data load/i],
    ["final-sync", /not plaintext/i],
    ["final-sync", /foreign keys are implemented as triggers/i],
    ["final-sync", /changed since it was read, and set it on the destination/i],
    ["final-sync", /encrypted columns by their plaintext/i],
    ["sign-in", /tried in the parallel run/i],
    ["realtime-replacement", /tried in the parallel run/i],
    ["data-load", /write the columns encrypted under it again/i],
    ["data-load", /rows without a user/i],
    ["user-load", /session_replication_role to replica[^.]*on again/i],
    ["secrets", /without the key/i],
    ["final-sync", /added, changed or deleted/i],
    ["final-sync", /load it again/i],
    ["final-sync", /contents[^.]*not (the )?row counts only/i],
    ["parallel-run", /test accounts, or switch/i],
    ["verification", /test accounts, or switch/i],
    ["mail-and-domains", /SPF[^.]*rather than add a second/i],
    ["api-layer", /until the final sync closes the source to writes/i],
    ["api-layer", /not removed before the cut-over/i],
    ["functions", /until the final sync closes the source to writes/i],
    ["functions", /not removed before the cut-over/i],
    ["data-load", /queue[^.]*\bonce\b/i],
    ["final-sync", /empty the destination's queues/i],
    ["final-sync", /closed to writes/i],
    ["cut-over", /source stays closed to writes/i],
    ["password-hashes", /reset[^.]*cut-over/i],
    ["cut-over", /reset/i],
    ["mail-and-domains", /beside the existing/i],
    ["mail-and-domains", /replace none/i],
    ["data-load", /whether or not a trigger encrypts them, check/i],
    ["final-sync", /whether or not a trigger encrypts them, check/i],
  ])("%s says %s", (id, wanted) => {
    expect(step(id).summary).toMatch(wanted);
  });

  test.each([
    ["mail-and-domains", /point the DNS/i],
    ["queues", /move any messages/i],
    ["storage-objects", /\bmove\b/i],
    ["functions", /\bmove\b/i],
    ["sign-in", /\btest\b(?! accounts)/i],
    ["realtime-replacement", /\btest\b(?! accounts)/i],
  ])("%s does not say %s before the cut-over", (id, unwanted) => {
    const { title, summary } = step(id);
    expect(`${title}. ${summary}`).not.toMatch(unwanted);
  });

  test.each([
    ["secrets", /carry it over before anything is encrypted/i, /create the secrets/i],
    ["final-sync", /closed to writes/i, /undo what/i],
    ["final-sync", /switch triggers off/i, /undo what/i],
    ["final-sync", /undo what/i, /carry over what/i],
    ["final-sync", /consumers off/i, /copy the waiting/i],
    ["final-sync", /empty the destination's queues/i, /copy the waiting/i],
    ["final-sync", /carry over what/i, /compare the contents/i],
    ["parallel-run", /test accounts/i, /run the destination beside/i],
    ["verification", /test accounts/i, /check on the destination/i],
    ["schema-load", /default privileges/i, /load the schema into/i],
    ["user-load", /triggers on the user table/i, /load the users with/i],
    ["data-load", /triggers fire/i, /load the data with/i],
    ["data-load", /queue messages once/i, /load the data with/i],
    ["storage-objects", /private/i, /copy the files/i],
    ["oauth-redirects", /one URL only/i, /beside the old one/i],
    ["cut-over", /live accounts/i, /switch the application/i],
    ["final-sync", /triggers on again/i, /delete them on the destination/i],
    ["final-sync", /stop the writers/i, /undo what/i],
    ["final-sync", /carry over what/i, /check each sequence/i],
    ["final-sync", /carry over what/i, /rows without a user/i],
    ["final-sync", /write the columns/i, /switch all triggers on again/i],
    ["final-sync", /write the columns/i, /not plaintext/i],
    ["final-sync", /not plaintext/i, /switch all triggers on again/i],
    ["final-sync", /copy the waiting/i, /switch all triggers on again/i],
    ["final-sync", /write the columns/i, /delete the kept plaintext/i],
    ["data-load", /load the data with/i, /rows without a user/i],
    ["data-load", /write the columns/i, /switch all triggers on again/i],
    ["data-load", /write the columns/i, /not plaintext/i],
    ["data-load", /not plaintext/i, /switch all triggers on again/i],
    ["data-load", /load the data with/i, /switch all triggers on again/i],
    ["cut-over", /live accounts/i, /start the queue consumers/i],
    ["final-sync", /by their plaintext/i, /delete the kept plaintext/i],
    ["final-sync", /carry over what/i, /write the columns/i],
    ["final-sync", /stop the writers/i, /read again any stored secret/i],
    ["data-load", /load the data with/i, /write the columns/i],
  ])("%s says %s before %s", (id, earlier, later) => {
    const { summary } = step(id);
    expect(summary.search(earlier)).toBeGreaterThanOrEqual(0);
    expect(summary.search(later)).toBeGreaterThan(summary.search(earlier));
  });

  test("fills the user table before the data is loaded and its foreign keys are validated", () => {
    expect(step("data-load").after).toContainEqual({ step: "user-load" });
  });
});
