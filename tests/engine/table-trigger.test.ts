import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Redactor } from "../../src/collect/redact.ts";
import { analyze, loadRulePack, parseSnapshot } from "../../src/index.ts";
import { manifestEntries } from "../fixture/manifest.ts";
import { SNAPSHOT_VARIANTS } from "../snapshots/paths.ts";
import { emptySnapshot } from "./build.ts";

const pack = loadRulePack();
/** Each rule's schema, with a table and a WHEN condition that calls a function of that schema. */
const MANAGED = [
  { schema: "auth", table: "identities", when: "WHEN (auth.uid() IS NOT NULL)" },
  { schema: "storage", table: "objects", when: "WHEN (storage.extension(new.name) = 'jpg')" },
  { schema: "realtime", table: "messages", when: "WHEN (realtime.topic() = 'cellar')" },
];

/** The schema rule's findings for a user's trigger on the table, with `when` in its definition. */
function reported(schema: string, table: string, when: string): number {
  const redactor = new Redactor({ exact: [], prefix: [] });
  const definition = redactor.expression(
    `CREATE TRIGGER t AFTER INSERT ON ${schema}.${table} FOR EACH ROW ${when} EXECUTE FUNCTION app.f()`,
  );
  if (definition === null) throw new Error("the definition was not read");
  const snapshot = {
    ...emptySnapshot(),
    triggers: [
      {
        schema,
        table,
        name: "t",
        routine: { schema: "app", name: "f", signature: "" },
        definition,
        enabled: true,
      },
    ],
  };
  const rule = `db.${schema}.table-trigger`;
  return analyze(snapshot, pack).findings.filter((finding) => finding.rule_id === rule).length;
}

describe("the rules for triggers on managed tables", () => {
  test.each(MANAGED)(
    "a user's trigger on the $table table of $schema is reported",
    ({ schema, table }) => {
      expect(reported(schema, table, "")).toBe(1);
    },
  );

  test.each(MANAGED)(
    "one on the $table table of $schema whose WHEN condition calls a function of $schema is not",
    ({ schema, table, when }) => {
      expect(reported(schema, table, when)).toBe(0);
    },
  );

  test.each(Object.values(SNAPSHOT_VARIANTS))(
    "on PostgreSQL $major every other trigger in a managed schema calls a function of that schema",
    ({ snapshot }) => {
      const own = new Set(
        manifestEntries().flatMap((entry) => {
          const location = entry["location"] as { database?: Record<string, string>[] } | undefined;
          return (location?.database ?? [])
            .filter((at) => at["object"] === "trigger")
            .map((at) => `${at["schema"]}.${at["table"]}.${at["name"]}`);
        }),
      );
      const managed = new Set(pack.manifest.platform.managed_schemas);
      const platform = parseSnapshot(readFileSync(snapshot, "utf8")).triggers.filter(
        (trigger) =>
          managed.has(trigger.schema) &&
          !own.has(`${trigger.schema}.${trigger.table}.${trigger.name}`),
      );
      // The rationales of these two rules speak of triggers found on the images.
      expect(platform.map((trigger) => trigger.schema)).toEqual(
        expect.arrayContaining(["storage", "realtime"]),
      );
      expect(platform.filter((trigger) => trigger.routine.schema !== trigger.schema)).toEqual([]);
    },
  );
});
