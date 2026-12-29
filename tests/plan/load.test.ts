import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { acceptedSource, READ_NOT_BEFORE } from "../../scripts/lib/accepted-sources.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { compareText } from "../../src/model/canonical.ts";
import { InputFormatError } from "../../src/model/errors.ts";
import { OPTION_AREAS } from "../../src/model/plan.ts";
import { parsePlanDefinition, shippedPlanDefinition } from "../../src/plan/load.ts";
import { loadShims } from "../../src/shims/load.ts";

const texts = {
  steps: readFileSync("data/plan/steps.yaml", "utf8"),
  options: readFileSync("data/plan/options.yaml", "utf8"),
};
const { rules } = loadRulePack();
const { shims } = loadShims();

/** The shipped documents with one passage of one of them replaced. */
function changed(file: "steps" | "options", from: string | RegExp, to: string) {
  const text = texts[file].replace(from, to);
  expect(text).not.toBe(texts[file]);
  return { ...texts, [file]: text };
}

const refused = (documents: typeof texts, message: string, pack = rules): void => {
  expect(() => parsePlanDefinition(documents, pack, shims)).toThrow(InputFormatError);
  expect(() => parsePlanDefinition(documents, pack, shims)).toThrow(message);
};

describe("the shipped plan definition", () => {
  const definition = shippedPlanDefinition();

  test("loads against the built-in pack and shims", () => {
    expect(parsePlanDefinition(texts, rules, shims)).toEqual(definition);
    expect(definition.steps.definition_version).toBe(1);
  });

  test("every source is accepted and dated", () => {
    const sources = definition.steps.steps.flatMap((step) => step.sources);
    expect(sources.length).toBeGreaterThan(0);
    for (const { url, read } of sources) {
      expect(acceptedSource(url), url).toBe(true);
      expect(read >= READ_NOT_BEFORE, read).toBe(true);
    }
  });

  test("a step with a rules trigger is triggered by every rule it resolves", () => {
    for (const { id, trigger, resolves } of definition.steps.steps) {
      if (typeof trigger !== "object" || !("rules" in trigger)) continue;
      expect(
        resolves.filter((rule) => !trigger.rules.includes(rule)),
        id,
      ).toEqual([]);
    }
  });

  test("the triggers on auth ties, storage and realtime name every rule of the pack", () => {
    const ties = rules.filter((rule) => rule.severity !== "portable").map((rule) => rule.id);
    const named = (pattern: RegExp) => ties.filter((id) => pattern.test(id)).sort(compareText);
    const triggerOf = (step: string): string[] => {
      const trigger = definition.steps.steps.find(({ id }) => id === step)?.trigger;
      return typeof trigger === "object" && "rules" in trigger
        ? [...trigger.rules].sort(compareText)
        : [];
    };
    const authTies = [
      ...named(/^(db|code)\.auth\./),
      "code.client.ssr",
      "code.client.superseded-helper",
      "config.auth.hook",
    ].sort(compareText);
    for (const step of [
      "user-identity",
      "password-hashes",
      "auth-service",
      "user-load",
      "sign-in",
    ]) {
      expect(triggerOf(step), step).toEqual(authTies);
    }
    expect(triggerOf("storage-objects")).toEqual(named(/^(db|code|config)\.storage\./));
    expect(triggerOf("realtime-replacement")).toEqual(named(/^(db|code|config)\.realtime\./));
  });

  test("the catalogue covers each area and states a licence and a check date", () => {
    expect(definition.options.areas.map(({ area }) => area)).toEqual(OPTION_AREAS);
    const entries = definition.options.areas.flatMap(({ kinds }) =>
      kinds.flatMap((kind) => kind.entries),
    );
    for (const entry of entries) expect(entry.checked, entry.name).toBe("2026-12-28");
    expect(entries.filter((entry) => entry.keep_component)).toHaveLength(OPTION_AREAS.length);
  });
});

describe("the loader refuses", () => {
  test.each([
    ["a step document of another shape", "steps", "schema_version: 1", "schema_version: 2"],
    ["an options document of another shape", "options", "schema_version: 1", "schema_version: 2"],
  ] as const)("%s", (_name, file, from, to) => {
    refused(changed(file, from, to), "does not match the plan-");
  });

  test.each([
    ["an unknown step", "{ step: target-extensions }", "{ step: nowhere }", "unknown step nowhere"],
    [
      "an unknown rule in a trigger",
      /(rules:\s*\[\s*)db\.auth\.helper-call/,
      "$1db.auth.none",
      "unknown rule db.auth.none",
    ],
    ["an unknown rule in resolves", /(resolves:\s*\[)/, "$1db.x.y, ", "unknown rule db.x.y"],
    ["an unknown rule in when", /when: \[db\.auth\.helper-call\]/, "when: [db.x.z]", "db.x.z"],
    ["an unknown shim", "shim: roles", "shim: none-such", "unknown shim none-such"],
    ["a shim without when", /when: \[db\.auth\.helper-call\], /, "", "a shim and no when"],
    ["a duplicate step id", "- id: queues", "- id: secrets", "the step secrets is listed twice"],
    [
      "a cycle",
      "    after: []",
      "    after:\n      - { step: cut-over, when: [db.auth.helper-call] }",
      "a cycle",
    ],
    [
      "a rule resolved by two steps",
      /(resolves:\s*\[)db\.cron\.job/,
      "$1db.cron.outbound-request, db.cron.job",
      "the rule db.cron.outbound-request is resolved by outbound-senders and jobs-single-side",
    ],
    [
      "a portable rule resolved",
      /(resolves:\s*\[)db\.vault/,
      "$1db.fdw.server, db.vault",
      "resolves the portable rule db.fdw.server",
    ],
  ] as const)("%s", (_name, from, to, message) => {
    refused(changed("steps", from, to), message);
  });

  test.each([
    [
      "a portable rule in a trigger",
      /(rules:\s*\[\s*)db\.auth\.helper-call/,
      "$1db.fdw.server, db.auth.helper-call",
      "waits for the portable rule db.fdw.server",
    ],
    [
      "a portable rule in when",
      "when: [db.auth.helper-call]",
      "when: [db.fdw.server]",
      "waits for the portable rule db.fdw.server",
    ],
    [
      "a shim that does not answer the rule it relaxes",
      "shim: auth-helpers",
      "shim: roles",
      "names the shim roles, which does not answer db.auth.helper-call",
    ],
    [
      "a resolved rule the trigger does not name",
      /(id: queues[\s\S]*?rules:\s*\[\s*)db\.queue\.call,/,
      "$1",
      "the step queues resolves db.queue.call, which its trigger does not name",
    ],
  ] as const)("%s", (_name, from, to, message) => {
    refused(changed("steps", from, to), message);
  });

  test("a rule no step resolves", () => {
    const [first] = rules;
    if (first === undefined) throw new Error("the pack holds no rule");
    const added = { ...first, id: "db.new.rule" };
    refused(texts, "no step resolves the rule db.new.rule", [...rules, added]);
  });

  test("a rule resolved by a step with a facts trigger", () => {
    const [first] = rules;
    if (first === undefined) throw new Error("the pack holds no rule");
    const added = { ...first, id: "db.new.rule" };
    refused(
      changed("steps", /(id: policies-load[\s\S]*?resolves: \[)\]/, "$1db.new.rule]"),
      "the step policies-load resolves db.new.rule, which its trigger does not name",
      [...rules, added],
    );
  });

  test("a step naming an option area the catalogue lacks", () => {
    refused(changed("options", / {2}- area: rest[\s\S]*$/, ""), "unknown option area rest");
  });

  test.each([
    ["an area listed twice", "- area: storage", "- area: auth", "the area auth is listed twice"],
    [
      "a kind listed twice",
      "- id: library",
      "- id: identity-server",
      "the kind identity-server of auth is listed twice",
    ],
    ["entries out of name order", 'name: "Authelia"', 'name: "Zeta"', "not in name order"],
    ["two entries of one name", 'name: "Authelia"', 'name: "keycloak"', "not in name order"],
  ] as const)("%s", (_name, from, to, message) => {
    refused(changed("options", from, to), message);
  });

  test("an area with a tie to an open source service and no keep_component entry", () => {
    const without = changed(
      "options",
      /(name: "PostgREST"[\s\S]*?checked: "2026-12-28")\n +keep_component: true/,
      "$1",
    );
    refused(without, "the area rest has no keep_component entry");
  });
});
