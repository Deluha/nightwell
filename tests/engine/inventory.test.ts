import { describe, expect, test } from "vitest";
import { deriveInventory, fingerprintOf } from "../../src/engine/inventory.ts";
import { validateDocument } from "../../src/model/validate.ts";
import { emptySnapshot } from "./build.ts";

const options = { image: "supabase/postgres:1.0@sha256:x", managedSchemas: ["auth"] };

describe("deriveInventory", () => {
  const snapshot = emptySnapshot();
  snapshot.platform_migrations = { auth: "20250101", storage: null };
  snapshot.extensions = [
    { name: "b", version: "2", schema: "public" },
    { name: "a", version: "1", schema: "public" },
  ];
  const relation = (schema: string, name: string, kind: "table" | "sequence") => ({
    schema,
    name,
    kind,
    owner: "o",
    rls_enabled: false,
    rls_forced: false,
    replica_identity: "default" as const,
    extension: null,
    partitions: 0,
    definition: null,
    columns: [],
  });
  snapshot.relations = [
    relation("auth", "users", "table"),
    relation("auth", "seq", "sequence"),
    relation("public", "mine", "table"),
  ];
  const grant = (on: "table" | "database" | "schema", schema: string | null, name: string) => ({
    on,
    schema,
    name,
    signature: null,
    grantor: "g",
    grantee: "anon",
    privilege: "SELECT",
    grantable: false,
  });
  snapshot.grants = [
    grant("table", "auth", "users"),
    grant("table", "public", "mine"),
    grant("schema", null, "auth"),
    grant("database", null, "postgres"),
  ];

  const inventory = deriveInventory(snapshot, options);

  test("holds the managed schemas' relations and grants, never sequences or other schemas", () => {
    expect(inventory.objects.map((o) => [o.kind, o.schema, o.name])).toEqual([
      ["grant", null, "auth"],
      ["grant", "auth", "users"],
      ["table", "auth", "users"],
    ]);
    expect(inventory.database_grants).toEqual([{ grantee: "anon", privilege: "SELECT" }]);
  });

  test("the fingerprint sorts the extensions and carries the migrations", () => {
    expect(fingerprintOf(snapshot)).toEqual({
      server_version_num: snapshot.header.server_version_num,
      extensions: [
        { name: "a", version: "1" },
        { name: "b", version: "2" },
      ],
      auth_migration: "20250101",
      storage_migration: null,
    });
  });

  test("the result is valid against the inventory schema", () => {
    expect(validateDocument("inventory", inventory)).toEqual([]);
  });
});
