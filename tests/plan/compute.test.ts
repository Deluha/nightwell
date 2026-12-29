import { describe, expect, test } from "vitest";
import { expectGolden } from "../report/golden.ts";
import { primaryReport } from "../report/primary.ts";
import { loadCodeReport } from "../../scripts/lib/variants.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import type { Finding } from "../../src/model/finding.ts";
import type { RuleSummary } from "../../src/model/report.ts";
import type { Plan, PlanDefinition, PlanStepDefinition } from "../../src/model/plan.ts";
import { computePlan, factTriggers, factTriggersOf } from "../../src/plan/compute.ts";
import { shippedPlanDefinition } from "../../src/plan/load.ts";
import { loadShims } from "../../src/shims/load.ts";

/** The value a test relies on being there. */
function held<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("the test expects a value here");
  return value;
}

const definition = shippedPlanDefinition();
const { rules } = loadRulePack();
const tieRules = rules.filter((rule) => rule.severity !== "portable");

let serial = 0;
/** A finding of a shipped rule, with what a test changes. */
function found(rule: string, over: Partial<Finding> = {}): Finding {
  const known = rules.find(({ id }) => id === rule);
  serial += 1;
  return {
    id: serial.toString(16).padStart(16, "0"),
    rule_id: rule,
    severity: known?.severity ?? "needs-adapter",
    confidence: "certain",
    ...over,
  } as Finding;
}

const plan = (
  findings: Finding[],
  options: { shims?: boolean; facts?: Record<string, "met" | "unknown"> } = {},
): Plan =>
  computePlan(
    definition,
    { findings, rules: [], facts: options.facts ?? {} },
    { shims: options.shims ?? true },
  );

const ids = (result: Plan): string[] => result.steps.map(({ id }) => id);
const step = (result: Plan, id: string) => {
  const entry = result.steps.find((one) => one.id === id);
  expect(entry, id).toBeDefined();
  return held(entry);
};

const ALWAYS = [
  "confirm-unassessed",
  "target-extensions",
  "schema-load",
  "data-load",
  "parallel-run",
  "final-sync",
  "login-role-passwords",
  "oauth-redirects",
  "mail-and-domains",
  "sessions-and-keys",
  "verification",
  "cut-over",
  "key-rotation",
];

describe("the planner", () => {
  test("with no finding only the steps that are always there remain, in layers", () => {
    const result = plan([]);
    expect(ids(result).sort()).toEqual([...ALWAYS].sort());
    expect(result.steps.map((entry) => [entry.id, entry.layer])).toEqual([
      ["confirm-unassessed", 1],
      ["target-extensions", 1],
      ["oauth-redirects", 1],
      ["mail-and-domains", 1],
      ["sessions-and-keys", 1],
      ["schema-load", 2],
      ["data-load", 3],
      ["login-role-passwords", 3],
      ["parallel-run", 4],
      ["verification", 5],
      ["final-sync", 6],
      ["cut-over", 7],
      ["key-rotation", 8],
    ]);
    expect(step(result, "cut-over").because).toEqual({ always: true });
    expect(result.options).toEqual([]);
    expect(result).toMatchObject({ definition_version: 1, unplanned: [], suppressed: 0 });
  });

  test("a step comes with its trigger, its findings and the options of its area", () => {
    const sure = found("db.queue.queue");
    const unsure = found("db.queue.call", { confidence: "possible" });
    const result = plan([sure, unsure, found("db.fdw.server")]);
    expect(step(result, "queues")).toMatchObject({
      layer: 3,
      because: { rules: ["db.queue.call", "db.queue.queue"] },
      findings: [sure.id, unsure.id],
      only_possible: 1,
      after: [{ step: "target-extensions" }, { step: "schema-load" }],
    });
    expect(result.unplanned).toEqual([]);
    expect(result.steps.flatMap((entry) => entry.findings)).toHaveLength(2);

    const bucket = plan([found("db.storage.bucket")]);
    expect(bucket.options.map(({ area }) => area)).toEqual(["storage"]);
    expect(ids(bucket)).not.toContain("storage-access");
  });

  test("an edge with when holds only when one of its rules has a finding", () => {
    const without = plan([found("db.auth.jwt-claim-setting")]);
    expect(step(without, "schema-load").after.map((entry) => entry.step)).not.toContain(
      "auth-functions",
    );
    const held = plan([found("db.auth.helper-call")]);
    expect(step(held, "schema-load").after).toContainEqual({ step: "auth-functions" });
  });

  test("a shim on every finding relaxes a soft edge, and one without it makes it hard", () => {
    const covered = found("db.auth.helper-call", { shim: "auth-helpers" });
    const relaxed = plan([covered]);
    expect(step(relaxed, "schema-load").after).toContainEqual({
      step: "auth-functions",
      relaxed_by: "auth-helpers",
    });
    expect(step(relaxed, "auth-functions").shims).toEqual(["auth-helpers"]);
    expect(step(relaxed, "interim-shims")).toMatchObject({
      because: { shims: true },
      shims: ["auth-helpers"],
    });
    expect(step(relaxed, "remove-shims").shims).toEqual(["auth-helpers"]);

    const mixed = plan([covered, found("db.auth.helper-call")]);
    expect(step(mixed, "schema-load").after).toContainEqual({ step: "auth-functions" });

    const other = plan([found("db.auth.helper-call", { shim: "roles" })]);
    expect(step(other, "schema-load").after).toContainEqual({ step: "auth-functions" });

    const off = plan([covered], { shims: false });
    expect(off.shims_assumed).toBe(false);
    expect(step(off, "schema-load").after).toContainEqual({ step: "auth-functions" });
    expect(step(off, "auth-functions").shims).toEqual([]);
    expect(ids(off)).not.toContain("interim-shims");
    expect(ids(off)).not.toContain("remove-shims");
  });

  test("a relaxed edge does not raise the layer of the step that holds it", () => {
    // The soft edge's target is moved later, so that whether the edge holds changes a layer.
    const later = structuredClone(definition);
    held(later.steps.steps.find(({ id }) => id === "user-table-references")).after = [
      { step: "interim-shims" },
    ];
    const layer = (shims: boolean): number => {
      const findings = [found("db.auth.users-foreign-key", { shim: "auth-users" })];
      const result = computePlan(later, { findings, rules: [], facts: {} }, { shims });
      return step(result, "schema-load").layer;
    };
    expect(layer(true)).toBe(3);
    // Without the stand-ins `interim-shims` is absent, and the reference step is in the first layer.
    expect(layer(false)).toBe(2);
    const relaxed = computePlan(
      later,
      {
        findings: [found("db.auth.users-foreign-key", { shim: "auth-users" })],
        rules: [],
        facts: {},
      },
      { shims: true },
    );
    expect(step(relaxed, "user-table-references").layer).toBe(3);
  });

  test("one unrelaxed edge to a step outweighs a relaxed one, in either order", () => {
    const soft = found("db.roles.grant-to-api-role", { shim: "roles" });
    const hard = found("db.roles.grant-to-platform-role");
    expect(step(plan([soft]), "schema-load").after).toContainEqual({
      step: "api-roles",
      relaxed_by: "roles",
    });
    expect(step(plan([soft, hard]), "schema-load").after).toContainEqual({ step: "api-roles" });
    const reversed = structuredClone(definition);
    held(reversed.steps.steps.find(({ id }) => id === "schema-load")).after.reverse();
    const result = computePlan(
      reversed,
      { findings: [soft, hard], rules: [], facts: {} },
      { shims: true },
    );
    expect(step(result, "schema-load").after).toContainEqual({ step: "api-roles" });
  });

  test("a facts trigger that cannot be told keeps the step in the plan, said so", () => {
    expect(ids(plan([]))).not.toContain("policies-load");
    const result = plan([], { facts: { "policies-load": "unknown" } });
    expect(step(result, "policies-load").because).toEqual({ facts: "unknown" });
    expect(factTriggersOf(result)["policies-load"]).toBe("unknown");
    expect(factTriggersOf(undefined)).toEqual({});
  });

  test("a policy naming a platform role is planned and ordered as a grant to it is", () => {
    const policy = found("db.roles.policy-to-platform-role");
    const result = plan([policy]);
    expect(step(result, "api-roles").findings).toEqual([policy.id]);
    expect(result.unplanned).toEqual([]);
    const soft = found("db.roles.grant-to-api-role", { shim: "roles" });
    expect(step(plan([soft, policy]), "schema-load").after).toContainEqual({ step: "api-roles" });
    const grant = found("db.roles.grant-to-platform-role");
    for (const { id, after } of definition.steps.steps) {
      const conditions = after.filter(({ when }) => when?.includes(grant.rule_id));
      for (const { when } of conditions) expect(when, id).toContain(policy.rule_id);
    }
  });

  test("a call to a pgsodium function brings the step that reads the stored secrets", () => {
    const call = found("db.ext.pgsodium-call");
    const result = plan([call]);
    expect(step(result, "secrets").findings).toEqual([call.id]);
    expect(step(result, "secrets").summary).toMatch(/calls pgsodium functions/);
    expect(result.unplanned).toEqual([]);
  });

  test("a finding no step lists is reported as unplanned", () => {
    const external = found("acme.db.thing");
    expect(plan([external, found("db.fdw.server")]).unplanned).toEqual([external.id]);
  });

  test("every tie is planned, unplanned, suppressed or experimental, and counted once", () => {
    const suppression = { source: "config", reason: "r", expired: false } as never;
    const findings = [
      found("db.queue.queue"),
      found("db.queue.queue", { rule_id: "acme.db.external" }),
      found("db.queue.queue", { suppression }),
      found("db.cron.job"),
      found("db.cron.job"),
    ];
    const result = computePlan(
      definition,
      {
        findings,
        rules: [{ id: "db.cron.job", status: "experimental" } as RuleSummary],
        facts: {},
      },
      { shims: true },
    );
    const planned = new Set(result.steps.flatMap((entry) => entry.findings));
    expect(result.experimental).toBe(2);
    expect(planned.size + result.unplanned.length + result.suppressed + result.experimental).toBe(
      findings.length,
    );
  });

  test("suppressed ties are counted and left out; an expired suppression is not one", () => {
    const suppression = { reason: "r", expires: null, expired: false };
    const out = found("db.queue.queue", { suppression });
    const portable = found("db.fdw.server", { suppression });
    const expired = found("db.queue.call", {
      suppression: { ...suppression, expired: true },
    });
    const result = plan([out, portable, expired]);
    expect(result.suppressed).toBe(1);
    expect(step(result, "queues").findings).toEqual([expired.id]);
  });

  test("findings of an experimental rule are left out, as from the score", () => {
    const result = computePlan(
      definition,
      {
        findings: [found("db.queue.queue")],
        rules: [{ id: "db.queue.queue", status: "experimental" } as never],
        facts: {},
      },
      { shims: true },
    );
    expect(ids(result)).not.toContain("queues");
    expect(result.unplanned).toEqual([]);
  });
});

describe("facts triggers", () => {
  const subject = (schema: string | null) => ({
    subjects: [
      {
        subject: { kind: "policy" as const, schema, name: "p", signature: null, parent: null },
        facts: [],
        exposed: false,
      },
    ],
    database: [],
    calls: [],
  });
  const triggers = (
    ...args: Parameters<typeof factTriggers> extends [unknown, ...infer R] ? R : never
  ) => factTriggers(definition, ...args);

  test("a subject outside the managed schemas meets the trigger", () => {
    expect(triggers(subject("public"), "incomplete", ["auth"])).toEqual({ "policies-load": "met" });
  });

  test("one inside them does not", () => {
    expect(triggers(subject("auth"), "scanned", ["auth"])).toEqual({});
  });

  test("without a complete scan of the database it is unknown", () => {
    expect(triggers(subject("auth"), "incomplete", ["auth"])).toEqual({
      "policies-load": "unknown",
    });
    expect(triggers(null, "not-provided", [])).toEqual({ "policies-load": "unknown" });
  });
});

/** A repeatable sequence in [0, 1). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
}

/** The edges the definition gives a step, read from the definition and not from the planner. */
function expectedEdges(
  id: string,
  present: ReadonlySet<string>,
  findings: readonly Finding[],
  shims: boolean,
): string[] {
  const declared = held(definition.steps.steps.find((one) => one.id === id)).after;
  const active = declared.filter(
    ({ step, when }) =>
      present.has(step) &&
      (when === undefined || findings.some((finding) => when.includes(finding.rule_id))),
  );
  return [...new Set(active.map((edge) => edge.step))]
    .map((target) => {
      const relaxing = active
        .filter((edge) => edge.step === target)
        .map(({ when, shim }) =>
          shims &&
          shim !== undefined &&
          findings.every((finding) => !when?.includes(finding.rule_id) || finding.shim === shim)
            ? shim
            : null,
        );
      return relaxing.includes(null) ? target : `${target} relaxed by ${String(relaxing[0])}`;
    })
    .sort();
}

test("over random finding sets every edge of the definition holds, to a lower layer", () => {
  const random = seeded(7);
  const answering = loadShims().shims;
  let holding = 0;
  let relaxed = 0;
  for (let run = 0; run < 2000; run += 1) {
    const density = random();
    const coverage = random();
    const findings = tieRules
      .filter(() => random() < density)
      .map((rule) => {
        const shim =
          answering.find(({ answers }) => answers.includes(rule.id))?.id ?? held(answering[0]).id;
        return found(rule.id, random() < coverage ? { shim } : {});
      });
    const shims = random() < 0.7;
    const result = plan(findings, {
      shims,
      facts: random() < 0.5 ? { "policies-load": "met" } : {},
    });
    const present = new Set(ids(result));
    const layers = new Map(result.steps.map((entry) => [entry.id, entry.layer]));
    expect(result.unplanned).toEqual([]);
    for (const entry of result.steps) {
      const expected = expectedEdges(entry.id, present, findings, shims);
      expect(
        entry.after
          .map((edge) =>
            edge.relaxed_by === undefined
              ? edge.step
              : `${edge.step} relaxed by ${edge.relaxed_by}`,
          )
          .sort(),
        entry.id,
      ).toEqual(expected);
      const below = expected.filter((edge) => !edge.includes(" relaxed by "));
      holding += below.length;
      relaxed += expected.length - below.length;
      expect(entry.layer, entry.id).toBe(
        1 + Math.max(0, ...below.map((id) => held(layers.get(id)))),
      );
    }
  }
  expect(holding).toBeGreaterThan(0);
  expect(relaxed).toBeGreaterThan(0);
});

test("every step that resolves a rule comes before the cut-over, for a finding with no shim", () => {
  let checked = 0;
  for (const { id, resolves } of definition.steps.steps) {
    for (const rule of resolves) {
      const result = plan([found(rule)]);
      const reach = (from: string): boolean =>
        step(result, from).after.some(
          (edge) => edge.relaxed_by === undefined && (edge.step === id || reach(edge.step)),
        );
      expect(reach("cut-over"), `${id} for ${rule}`).toBe(true);
      checked += 1;
    }
  }
  expect(checked).toBe(tieRules.length);
});

/** Whether `later` must come after `earlier` when only the steps of `present` are in the plan. */
function follows(
  { steps }: PlanDefinition,
  present: ReadonlySet<string>,
  later: string,
  earlier: string,
): boolean {
  const byId = new Map<string, PlanStepDefinition>(steps.steps.map((entry) => [entry.id, entry]));
  const reached = new Map<string, boolean>();
  const reach = (id: string): boolean => {
    let known = reached.get(id);
    if (known === undefined) {
      known = held(byId.get(id)).after.some(
        (edge) => present.has(edge.step) && (edge.step === earlier || reach(edge.step)),
      );
      reached.set(id, known);
    }
    return known;
  };
  return reach(later);
}

// The order the roadmap states. An edge with `when` is taken as active here: the planner tests above
// hold when it is.
describe.each([
  ["user ids before the users' load", "user-identity", "user-load"],
  ["user ids before the data", "user-identity", "data-load"],
  ["the password decision before the cut-over", "password-hashes", "cut-over"],
  ["the roles before the schema", "api-roles", "schema-load"],
  ["the stand-ins before the schema", "interim-shims", "schema-load"],
  ["the schema before the policies", "schema-load", "policies-load"],
  ["the stored files before the storage policies go", "storage-objects", "storage-access"],
  ["a realtime replacement before the triggers go", "realtime-replacement", "realtime-retire"],
  ["the secrets before the schema", "secrets", "schema-load"],
  ["the secrets before the data", "secrets", "data-load"],
  ["jobs on one side before both run", "jobs-single-side", "parallel-run"],
  ["jobs made inactive before the data's load", "jobs-single-side", "data-load"],
  ["jobs made inactive before the users' load", "jobs-single-side", "user-load"],
  ["the data before the cut-over", "data-load", "cut-over"],
  ["the users before the cut-over", "user-load", "cut-over"],
  ["the policies before the cut-over", "policies-load", "cut-over"],
  ["sign-in moved before the cut-over", "sign-in", "cut-over"],
  ["the writes carried over before the cut-over", "final-sync", "cut-over"],
  ["the policies before the data", "policies-load", "data-load"],
  ["the policies before the API answers", "policies-load", "api-layer"],
  ["the policies before both run", "policies-load", "parallel-run"],
  ["the login service before the users' load", "auth-service", "user-load"],
  ["the users before sign-in moves", "user-load", "sign-in"],
  ["what sends requests before the schema", "outbound-senders", "schema-load"],
  ["the schema before the stored files", "schema-load", "storage-objects"],
  ["the schema before the queues", "schema-load", "queues"],
  ["the schema before the realtime objects are left out", "schema-load", "realtime-retire"],
  ["the storage rules replaced before both run", "storage-access", "parallel-run"],
  ["sign-in moved before both run", "sign-in", "parallel-run"],
  ["the login service before both run", "auth-service", "parallel-run"],
  ["the API layer before both run", "api-layer", "parallel-run"],
  ["the functions before both run", "functions", "parallel-run"],
  ["the clients prepared before both run", "client-configuration", "parallel-run"],
  ["the queues before both run", "queues", "parallel-run"],
  ["the realtime replacement before both run", "realtime-replacement", "parallel-run"],
  ["the login passwords before both run", "login-role-passwords", "parallel-run"],
  ["the stored files before both run", "storage-objects", "parallel-run"],
])("%s", (_name, earlier, later) => {
  test("over every choice of the steps that are not always there", () => {
    const always = definition.steps.steps.filter((entry) => entry.trigger === "always");
    const optional = definition.steps.steps.filter(
      (entry) => entry.trigger !== "always" && entry.id !== earlier && entry.id !== later,
    );
    // Only steps on a path between the two can matter, and there are few enough to try them all.
    const all = new Set(definition.steps.steps.map((entry) => entry.id));
    const between = optional.filter(
      (entry) =>
        follows(definition, all, entry.id, earlier) && follows(definition, all, later, entry.id),
    );
    expect(between.length).toBeLessThan(16);
    const fixed = [...always.map((entry) => entry.id), earlier, later];
    for (let mask = 0; mask < 2 ** between.length; mask += 1) {
      const chosen = between.filter((_entry, index) => (mask & (1 << index)) !== 0);
      const present = new Set([...fixed, ...chosen.map((entry) => entry.id)]);
      expect(follows(definition, present, later, earlier), [...present].join(" ")).toBe(true);
    }
  });
});

describe("the plan of the fixture", () => {
  const report = primaryReport();

  test("matches its golden copy", () => {
    const { steps, unplanned, suppressed, options } = held(report.plan);
    // One line a step: layer, id, findings, why, the shims it carries and what it comes after.
    const lines = steps.map(({ id, layer, because, findings, shims, after }) => {
      const order = after.map((edge) =>
        edge.relaxed_by === undefined ? edge.step : `${edge.step} (relaxed: ${edge.relaxed_by})`,
      );
      return `${layer} ${id}: ${findings.length} findings; because ${JSON.stringify(because)}; shims [${shims.join(", ")}]; after [${order.join(", ")}]`;
    });
    const areas = options.map(({ area }) => area).join(", ");
    lines.push(`options: ${areas}`, `unplanned: ${unplanned.length}`, `suppressed: ${suppressed}`);
    expectGolden("tests/golden/plan-primary.txt", `${lines.join("\n")}\n`);
  });

  test("every tie is listed by exactly one step", () => {
    const listed = held(report.plan).steps.flatMap((entry) => entry.findings);
    const ties = report.findings.filter((finding) => finding.severity !== "portable");
    expect(listed).toHaveLength(ties.length);
    expect(new Set(listed)).toEqual(new Set(ties.map((finding) => finding.id)));
    expect(held(report.plan).unplanned).toEqual([]);
  });

  test("the definition is left as it was by a plan that was changed", () => {
    const first = plan([found("db.storage.bucket")]);
    held(first.options[0]).kinds.length = 0;
    held(first.steps[0]).sources.length = 0;
    expect(held(plan([found("db.storage.bucket")]).options[0]).kinds.length).toBeGreaterThan(0);
  });
});

describe("the plan of a report joined with the fixture's code", () => {
  test.each([
    ["with the database", true, "met"],
    ["without it", false, "unknown"],
  ] as const)("%s, lists every tie once", async (_name, withDatabase, facts) => {
    const { report } = await loadCodeReport(loadRulePack(), withDatabase);
    const listed = held(report.plan).steps.flatMap((entry) => entry.findings);
    const ties = report.findings.filter((finding) => finding.severity !== "portable");
    expect(listed).toHaveLength(ties.length);
    expect(new Set(listed)).toEqual(new Set(ties.map((finding) => finding.id)));
    expect(held(report.plan).unplanned).toEqual([]);
    expect(step(held(report.plan), "functions").findings.length).toBeGreaterThan(0);
    expect(step(held(report.plan), "client-configuration").findings.length).toBeGreaterThan(0);
    expect(step(held(report.plan), "policies-load").because).toEqual({ facts });
  });
});
