// Live: needs Docker, the started fixture and NIGHTWELL_LIVE=1. The proof that nothing of the
// fixture's canary credentials, and no part of the connection string, reaches any output (R9): the
// snapshot, the JSON, HTML and Markdown reports, the terminal output, the file a snapshot command
// writes, an error and its stack, and the command line's standard error. The scan runs as a login role
// of its own, with a random name and password, so that those parts are values no output has a reason
// to hold.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { analyze, collectSnapshot, loadRulePack, render } from "../../src/index.ts";
import { canonicalJson } from "../../src/model/canonical.ts";
import { capture, tempDir } from "../cli/harness.ts";
import { urlSlots } from "../cli/url-slots.ts";
import {
  LIVE,
  createScanRole,
  dropRole,
  dropStaleRoles,
  hostAndPort,
  urlFor,
  type TestRole,
} from "./live.ts";

const PREFIX = "nw_proof_secret_";
// A password the database does not know; random, so it is no fixed value in this file.
const WRONG_PASSWORD = `wrong${randomBytes(9).toString("hex")}`;
const ENV = "NIGHTWELL_PROOF_DATABASE_URL";
const canaries = (
  JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as { canaries: { value: string }[] }
).canaries.map((canary) => canary.value);

/** Every form a credential could take in an output: raw, encoded or lower-cased. */
function forms(value: string): string[] {
  const bytes = Buffer.from(value);
  return [
    value,
    value.toLowerCase(),
    bytes.toString("base64"),
    bytes.toString("base64url"),
    encodeURIComponent(value),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
  ].filter((form, index, all) => all.indexOf(form) === index);
}

function expectNoSecret(label: string, text: string, parts: readonly string[]): void {
  for (const value of [...canaries, ...parts]) {
    for (const form of forms(value)) {
      // The label names the output; the value is never part of an assertion message.
      expect(text.includes(form), `${label} holds a secret form of length ${form.length}`).toBe(
        false,
      );
    }
  }
}

/** An error as it can reach a person: its message, its stack, its cause and every own property. */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause === undefined ? "" : errorText(error.cause);
  return [
    error.name,
    error.message,
    error.stack ?? "",
    cause,
    JSON.stringify(error, Object.getOwnPropertyNames(error)),
  ].join("\n");
}

describe.skipIf(!LIVE)("secrets never leave", () => {
  let role: TestRole | undefined;
  let url = "";
  let parts: string[] = [];

  beforeAll(async () => {
    await dropStaleRoles(PREFIX);
    role = await createScanRole(PREFIX);
    url = urlFor(role.name, role.password);
    // The user, the password and the host with its port; the user is only a part of what is checked
    // where the output cannot name a role of the database.
    parts = [role.password, hostAndPort(), url];
  }, 60_000);

  afterAll(async () => {
    if (role !== undefined) await dropRole(role);
  }, 60_000);

  test("the snapshot and the JSON, HTML and Markdown reports hold no canary and no part of the connection string", async () => {
    const snapshot = await collectSnapshot({ connectionString: url });
    const report = analyze(snapshot, loadRulePack());
    expect(report.inputs.database).toBe("scanned");
    expectNoSecret("the snapshot", canonicalJson(snapshot), parts);
    expectNoSecret("the JSON report", render(report, "json"), parts);
    // The role exists in the database, so a snapshot may name it as it names every role; nothing
    // else of the connection reaches the report.
    expect(render(report, "json")).not.toContain(role?.name ?? "");
    for (const format of ["html", "markdown"] as const) {
      const written = render(report, format, { verbose: true });
      expectNoSecret(`the ${format} report`, written, parts);
      expect(written).not.toContain(role?.name ?? "");
    }
  }, 120_000);

  test("the terminal output holds none of them, with colour on and off and verbose on", async () => {
    for (const colour of ["--color", "--no-color"]) {
      const shown = await capture(["audit", "--db", `env:${ENV}`, "--verbose", colour], {
        env: { [ENV]: url },
      });
      expect(shown.code).toBe(0);
      const named = [...parts, role?.name ?? ""];
      expectNoSecret(`the terminal output (${colour})`, shown.out, named);
      expectNoSecret(`the verbose standard error (${colour})`, shown.err, named);
    }
  }, 120_000);

  test("the command line's standard error and the files it writes hold none of them", async () => {
    const dir = tempDir();
    const file = join(dir, "catalog.json");
    const taken = await capture(["snapshot", "--db", `env:${ENV}`, "--out", file, "--verbose"], {
      env: { [ENV]: url },
    });
    expect(taken).toMatchObject({ code: 0, out: "" });
    expectNoSecret("the snapshot command's standard error", taken.err, [
      ...parts,
      role?.name ?? "",
    ]);
    expectNoSecret("the snapshot file", readFileSync(file, "utf8"), parts);

    const wrong = urlFor(role?.name ?? "", WRONG_PASSWORD);
    const failures = [
      await capture(["audit", "--db", `env:${ENV}`], { env: { [ENV]: wrong } }),
      await capture(["audit", "--db", `env:${ENV}`, "--timeout", "0.001"], { env: { [ENV]: url } }),
    ];
    for (const failed of failures) {
      expect(failed.code).toBe(3);
      expect(failed.out).toBe("");
      expect(failed.err).not.toBe("");
      expectNoSecret("the standard error of a failed command", failed.err, [
        ...parts,
        role?.name ?? "",
        WRONG_PASSWORD,
      ]);
    }
  }, 120_000);

  test("the connection string typed into any argument is never echoed", async () => {
    for (const { slot, argv } of urlSlots(url)) {
      const typed = await capture(argv);
      expectNoSecret(`the output for ${slot}`, `${typed.out}${typed.err}`, [
        ...parts,
        role?.name ?? "",
      ]);
    }
  }, 60_000);

  test("an error from a wrong password and one from a spent deadline hold none of them, stack included", async () => {
    const password = WRONG_PASSWORD;
    const attempts = [
      { connectionString: urlFor(role?.name ?? "", password) },
      { connectionString: url, deadlineMs: 1 },
    ];
    for (const attempt of attempts) {
      const error: unknown = await collectSnapshot(attempt).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expectNoSecret("an error and its stack", errorText(error), [
        ...parts,
        role?.name ?? "",
        password,
      ]);
    }
  }, 120_000);
});
