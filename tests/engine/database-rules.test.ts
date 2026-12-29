import { describe, expect, test } from "vitest";
import { analyze, loadRulePack } from "../../src/index.ts";
import { compareText } from "../../src/model/canonical.ts";
import type { CatalogSnapshot } from "../../src/model/snapshot.ts";
import { emptySnapshot, policy, routine } from "./build.ts";

const pack = loadRulePack();

const found = (snapshot: CatalogSnapshot, rule: string): string[] =>
  analyze(snapshot, pack)
    .findings.filter((finding) => finding.rule_id === rule)
    .map((finding) => finding.evidence.matched);

describe("db.roles.policy-to-platform-role", () => {
  const forRoles = (...roles: string[]): string[] =>
    found(
      { ...emptySnapshot(), policies: [policy("public", "t", "p", null, { roles })] },
      "db.roles.policy-to-platform-role",
    );

  test("a policy for a platform role is reported", () => {
    expect(forRoles("supabase_auth_admin")).toEqual(["supabase_auth_admin"]);
  });

  test("a policy for an API role or for a role of a similar name is not", () => {
    expect(forRoles("authenticated", "service_role", "supabase_auth_admin_2", "public")).toEqual(
      [],
    );
  });
});

describe("db.ext.pgsodium-call", () => {
  const calls = (schema: string, body: string): string[] =>
    found({ ...emptySnapshot(), routines: [routine(schema, "f", body)] }, "db.ext.pgsodium-call");
  const CALL = "K:select pgsodium . crypto_aead_det_decrypt ( x )";

  test("a call to a pgsodium routine is reported", () => {
    expect(calls("app", CALL)).toEqual(["pgsodium.crypto_aead_det_decrypt"]);
  });

  test("a call from within the pgsodium schema is not", () => {
    expect(calls("pgsodium", CALL)).toEqual([]);
  });

  test("a call to a schema of a similar name is not", () => {
    expect(calls("app", "K:select pgsodium_like . crypto_aead_det_decrypt ( x )")).toEqual([]);
  });
});

test("the two platform-role rules of the built-in pack name the same roles", () => {
  const { rules } = loadRulePack();
  const roles = (id: string): string[] => {
    const match = JSON.stringify(rules.find((rule) => rule.id === id)?.match);
    const list = /"names-role":\{"exact":(\[[^\]]*\])/.exec(match)?.[1] ?? "[]";
    return (JSON.parse(list) as string[]).sort(compareText);
  };
  const granted = roles("db.roles.grant-to-platform-role");
  expect(granted.length).toBeGreaterThan(1);
  expect(roles("db.roles.policy-to-platform-role")).toEqual(granted);
});
