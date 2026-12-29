import { describe, expect, test } from "vitest";
import { analyze } from "../../src/engine/analyze.ts";
import { extractFacts } from "../../src/engine/facts.ts";
import { loadRulePack } from "../../src/engine/pack.ts";
import { defaultPrivilegeSubject, grantSubject } from "../../src/model/finding.ts";
import { TIE_KINDS } from "../../src/model/enumerations.ts";
import { computeScore, computeShares, sharesOf } from "../../src/score/compute.ts";
import { loadScoreDefinition } from "../../src/score/load.ts";
import { emptySnapshot, policy, relation, routine } from "../engine/build.ts";
import { area, codeFinding, configFinding, dbFinding, inputs, scoreOf } from "./build.ts";

const definition = loadScoreDefinition();
const many = (
  count: number,
  severity: "needs-replacement" | "needs-redesign" = "needs-replacement",
) => Array.from({ length: count }, (_, i) => dbFinding(`${severity}${i}`, { severity }));

describe("bands", () => {
  test.each([
    [0, 0, "none"],
    [1, 0, "low"],
    [9, 0, "low"],
    [10, 0, "medium"],
    [49, 0, "medium"],
    [50, 0, "high"],
    [0, 2, "low"],
    [0, 3, "medium"],
    [0, 9, "medium"],
    [0, 10, "high"],
  ] as const)("%i replacement and %i redesign items are %s", (replacement, redesign, band) => {
    const findings = [...many(replacement), ...many(redesign, "needs-redesign")];
    expect(area(scoreOf(findings), "database").band).toBe(band);
  });

  test("certain and probable items count together, possible ones do not", () => {
    const findings = [
      ...many(5),
      ...Array.from({ length: 5 }, (_, i) => dbFinding(`p${i}`, { confidence: "probable" })),
      ...Array.from({ length: 60 }, (_, i) => dbFinding(`q${i}`, { confidence: "possible" })),
    ];
    expect(area(scoreOf(findings), "database").band).toBe("medium");
  });

  test("an item of two confidences counts once in the band and in each column", () => {
    const findings = [
      ...many(9),
      dbFinding("needs-replacement0", { confidence: "probable", severity: "needs-redesign" }),
    ];
    const found = area(scoreOf(findings), "database");
    expect(found.band).toBe("low");
    expect(found.ties?.[0]?.severities["needs-replacement"]).toBe(9);
    expect(found.ties?.[1]?.severities["needs-redesign"]).toBe(1);
  });
});

describe("counts", () => {
  test("an item counts once, at its worst severity, with that finding's tie kind", () => {
    const found = area(
      scoreOf([
        dbFinding("a", { tie_kind: "postgres-extension" }),
        dbFinding("a", { severity: "needs-redesign", tie_kind: "hosted-platform" }),
      ]),
      "database",
    );
    expect(found.ties?.[0]).toEqual({
      confidence: "certain",
      resolutions: { shim: 0, per_item: 1 },
      severities: { "needs-replacement": 0, "needs-redesign": 1 },
      tie_kinds: { "postgres-extension": 0, "open-source-service": 0, "hosted-platform": 1 },
    });
  });

  test("tie kinds of equal severity are broken by the order of the enumeration", () => {
    const ties = [...TIE_KINDS].reverse().map((kind) => dbFinding("a", { tie_kind: kind }));
    const found = area(scoreOf(ties), "database").ties?.[0]?.tie_kinds;
    expect(found?.[TIE_KINDS[0]]).toBe(1);
    expect(Object.values(found ?? {}).reduce((a, b) => a + b)).toBe(1);
  });

  test("code and configuration items are places and keys", () => {
    const found = area(
      scoreOf([
        codeFinding("a.ts", 1, 1),
        codeFinding("a.ts", 1, 1),
        codeFinding("a.ts", 1, 2),
        configFinding("c.toml", "a.b"),
        configFinding("c.toml", "a.b"),
        configFinding("c.toml", "a.c"),
      ]),
      "database",
    );
    expect(found.ties?.[0]?.severities["needs-replacement"]).toBe(4);
  });

  test("portable, suppressed and experimental findings are left out", () => {
    const suppression = { reason: "r", expires: null, expired: false };
    const findings = [
      dbFinding("portable", { severity: "portable", tie_kind: null }),
      dbFinding("suppressed", { suppression }),
      dbFinding("experimental", { rule_id: "db.test.experimental" }),
    ];
    const rules = [{ id: "db.test.experimental", status: "experimental" as const }];
    expect(area(scoreOf(findings, { rules }), "database").band).toBe("none");
    const expired = dbFinding("e", { suppression: { ...suppression, expired: true } });
    expect(area(scoreOf([expired]), "database").band).toBe("low");
  });
});

describe("items of privileges", () => {
  const API_ROLES = ["anon", "authenticated", "service_role"];
  const TABLE = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
  const pack = loadRulePack();
  const restOf = (snapshot: ReturnType<typeof emptySnapshot>) =>
    area(analyze(snapshot, pack).score ?? scoreOf([]), "rest");
  const certainItems = (snapshot: ReturnType<typeof emptySnapshot>) =>
    Object.values(restOf(snapshot).ties?.[0]?.severities ?? {}).reduce((a, b) => a + b, 0);

  test("default privileges alone leave the REST band low", () => {
    const snapshot = emptySnapshot();
    const types = [
      ["table", TABLE],
      ["sequence", ["SELECT", "UPDATE", "USAGE"]],
      ["function", ["EXECUTE"]],
      ["type", ["USAGE"]],
    ] as const;
    for (const role of ["postgres", "other"]) {
      for (const [object_type, privileges] of types) {
        for (const grantee of API_ROLES) {
          for (const privilege of privileges) {
            snapshot.default_privileges.push({
              role,
              schema: "public",
              object_type,
              grantee,
              privilege,
              grantable: false,
            });
          }
        }
      }
    }
    expect(restOf(snapshot).band).toBe("low");
  });

  test("a table's grants and its exposure are one item, a same-named function a second", () => {
    const snapshot = emptySnapshot();
    const expose = (on: "table" | "function", privileges: readonly string[]) => {
      const signature = on === "function" ? "" : null;
      const object = { schema: "public", name: "t", signature };
      for (const role of API_ROLES) {
        const held = on === "table" ? "relation" : on;
        snapshot.privileges.push({ role, on: held, ...object, granted: [...privileges] });
        for (const privilege of privileges) {
          const grant = { on, ...object, grantor: "o", grantee: role, privilege };
          snapshot.grants.push({ ...grant, grantable: false });
        }
      }
    };
    for (const role of API_ROLES) {
      const object = { schema: "public", name: "public", signature: null };
      snapshot.privileges.push({ role, on: "schema", ...object, granted: ["USAGE"] });
    }
    snapshot.relations.push(relation("public", "t"));
    expose("table", TABLE);
    const fired = analyze(snapshot, pack).findings.map((finding) => finding.rule_id);
    expect(fired).toContain("db.rest.exposed-relation");
    expect(certainItems(snapshot)).toBe(1);
    snapshot.routines.push(routine("public", "t", null));
    expose("function", ["EXECUTE"]);
    expect(certainItems(snapshot)).toBe(2);
  });

  const grant = (
    on: string,
    schema: string | null,
    name: string,
    grantee = "r",
    signature: string | null = null,
  ) =>
    dbFinding("g", {
      subject: grantSubject({ on, schema, name, signature, grantee, privilege: "P" }),
    });
  const items = (findings: Parameters<typeof scoreOf>[0]) =>
    area(scoreOf(findings), "database").ties?.[0]?.severities["needs-replacement"];

  test("function overloads are separate items; a database and a type are one each", () => {
    const overloads = [
      grant("function", "s", "f", "r", "integer"),
      grant("function", "s", "f", "q", "integer"),
      grant("function", "s", "f", "r", "text"),
    ];
    expect(items(overloads)).toBe(2);
    expect(items([grant("database", null, "d"), grant("database", null, "d", "q")])).toBe(1);
    expect(items([grant("type", "s", "y"), grant("type", "s", "y", "q")])).toBe(1);
  });

  test("column, schema and default-privilege subjects count as their object", () => {
    const drafted = (schema: string | null, object_type: string) =>
      dbFinding("d", {
        subject: defaultPrivilegeSubject({
          role: "o",
          schema,
          object_type,
          grantee: "r",
          privilege: "P",
        }),
      });
    const found = area(
      scoreOf([
        grant("table", "s", "t"),
        grant("column", "s", "t.c"),
        grant("schema", null, "s"),
        drafted("s", "table"),
        drafted(null, "table"),
        drafted(null, "function"),
      ]),
      "database",
    );
    // The table, the schema and the database's default privileges.
    expect(found.ties?.[0]?.severities["needs-replacement"]).toBe(3);
  });
});

describe("status", () => {
  test("an area with no input scanned is not scanned, never zero", () => {
    const score = scoreOf([], {
      inputs: inputs("not-provided", "not-provided", "not-provided"),
      shares: { database: { tied: 0, total: 1 } },
    });
    for (const entry of score.areas) {
      expect(entry).toMatchObject({ status: "not-scanned", band: null, ties: null, share: null });
      expect(entry.gaps.map((gap) => gap.input)).toEqual(definition.areas[entry.area].inputs);
    }
  });

  test("an input that is not scanned in full makes the area incomplete and is named", () => {
    const score = scoreOf([], { inputs: inputs("scanned", "scanned", "incomplete") });
    expect(area(score, "database")).toMatchObject({ status: "scanned", gaps: [], band: "none" });
    expect(area(score, "auth")).toMatchObject({
      status: "incomplete",
      gaps: [{ input: "project-config", status: "incomplete" }],
      band: "none",
    });
  });
});

describe("shares", () => {
  const snapshot = emptySnapshot();
  snapshot.relations.push(
    relation("public", "t"),
    relation("public", "u"),
    relation("public", "hidden"),
    relation("public", "v", { kind: "view" }),
  );
  snapshot.routines.push(routine("public", "f", null));
  snapshot.policies.push(policy("public", "t", "own", null), policy("managed", "o", "x", null));
  for (const [on, name, signature, granted] of [
    ["schema", "public", null, ["USAGE"]],
    ["relation", "t", null, ["SELECT"]],
    ["relation", "v", null, ["TRIGGER"]],
    ["function", "f", "", ["EXECUTE"]],
  ] as const) {
    const schema = "public";
    snapshot.privileges.push({ role: "anon", on, schema, name, signature, granted: [...granted] });
  }
  const facts = extractFacts(snapshot, {
    exposedSchemas: ["public"],
    managedSchemas: ["managed"],
    toolingSchemas: [],
  });
  const shares = (findings: Parameters<typeof computeShares>[2]) =>
    computeShares(definition, facts, findings, [], ["managed"]);

  test("only the areas that declare a population have one", () => {
    expect(shares([])).toEqual({
      // Four tables and views less the view, one function and one policy outside managed schemas.
      database: { tied: 0, total: 5 },
      rest: { tied: 0, total: 2 },
    });
  });

  test("a finding on a part of a table counts as the table; a policy counts as itself", () => {
    const column = dbFinding("c", {
      subject: { kind: "column", schema: "public", name: "c", signature: null, parent: "public.t" },
    });
    const table = dbFinding("t", {
      subject: { kind: "table", schema: "public", name: "t", signature: null, parent: null },
    });
    expect(shares([column, table]).database).toEqual({ tied: 1, total: 5 });
    const own = dbFinding("own", {
      subject: {
        kind: "policy",
        schema: "public",
        name: "own",
        signature: null,
        parent: "public.t",
      },
    });
    expect(shares([column, own]).database).toEqual({ tied: 2, total: 5 });
  });

  test("a tie of another area, a possible one and one outside the population count nothing", () => {
    const subject = { kind: "table", schema: "public", name: "t", signature: null, parent: null };
    const outside = dbFinding("x", {
      subject: {
        kind: "policy",
        schema: "managed",
        name: "x",
        signature: null,
        parent: "managed.o",
      },
    });
    const found = shares([
      dbFinding("a", { area: "auth", subject: { ...subject, kind: "table" } }),
      dbFinding("b", { confidence: "possible", subject: { ...subject, kind: "table" } }),
      outside,
    ]);
    expect(found.database?.tied).toBe(0);
    expect(found.rest?.tied).toBe(0);
  });

  test("suppressed and experimental findings tie nothing until a suppression expires", () => {
    const subject = { kind: "table", schema: "public", name: "t", signature: null, parent: null };
    const suppression = { reason: "r", expires: null, expired: false };
    const of = (extra: Parameters<typeof dbFinding>[1]) =>
      computeShares(
        definition,
        facts,
        [dbFinding("a", { subject: { ...subject, kind: "table" }, ...extra })],
        [{ id: "db.test.experimental", status: "experimental" }],
        ["managed"],
      ).database?.tied;
    expect(of({ suppression })).toBe(0);
    expect(of({ rule_id: "db.test.experimental" })).toBe(0);
    expect(of({ suppression: { ...suppression, expired: true } })).toBe(1);
  });

  test("a function and a table of one name are two members", () => {
    const same = emptySnapshot();
    same.relations.push(relation("public", "x", { kind: "foreign-table" }));
    same.routines.push(routine("public", "x", null));
    for (const [on, name, signature, granted] of [
      ["schema", "public", null, "USAGE"],
      ["relation", "x", null, "SELECT"],
      ["function", "x", "", "EXECUTE"],
    ] as const) {
      const object = { schema: "public", name, signature };
      same.privileges.push({ role: "anon", on, ...object, granted: [granted] });
    }
    const column = dbFinding("c", {
      area: "rest",
      subject: { kind: "column", schema: "public", name: "c", signature: null, parent: "public.x" },
    });
    const found = computeShares(
      definition,
      extractFacts(same, { exposedSchemas: ["public"], managedSchemas: [], toolingSchemas: [] }),
      [column, dbFinding("x", { area: "rest" })],
      [],
      [],
    );
    expect(found.rest).toEqual({ tied: 2, total: 2 });
  });

  test("an empty population gives no share", () => {
    const empty = extractFacts(emptySnapshot(), {
      exposedSchemas: ["public"],
      managedSchemas: [],
      toolingSchemas: [],
    });
    expect(computeShares(definition, empty, [dbFinding("a")], [], [])).toEqual({
      database: null,
      rest: null,
    });
  });

  test("an analysis carries the shares of its database, and none without one", () => {
    const pack = loadRulePack();
    const scored = analyze(snapshot, pack).score;
    expect(sharesOf(scored).database?.total).toBeGreaterThan(0);
    for (const share of Object.values(sharesOf(scored))) {
      if (share) expect(share.tied).toBeLessThanOrEqual(share.total);
    }
    expect(Object.values(sharesOf(analyze(null, pack).score)).every((s) => s === null)).toBe(true);
    expect(sharesOf(undefined)).toEqual({});
  });

  test("carried shares appear in the score", () => {
    const score = computeScore(
      definition,
      { inputs: inputs("scanned"), findings: [], rules: [] },
      { rest: { tied: 1, total: 2 } },
    );
    expect(area(score, "rest").share).toEqual({ tied: 1, total: 2 });
    expect(area(score, "auth").share).toBeNull();
  });
});

describe("the split by resolution", () => {
  const split = (findings: Parameters<typeof scoreOf>[0], name: "database" | "auth" = "database") =>
    area(scoreOf(findings), name).ties?.map((entry) => entry.resolutions);
  const covered = { shim: "auth-users" };

  test("an item is covered only when every counted tie on it is", () => {
    expect(split([dbFinding("a", covered)])?.[0]).toEqual({ shim: 1, per_item: 0 });
    expect(split([dbFinding("a", covered), dbFinding("a")])?.[0]).toEqual({
      shim: 0,
      per_item: 1,
    });
  });

  test.each([{ area: "auth" as const }, { confidence: "possible" as const }])(
    "an uncovered tie of the item elsewhere counts too: %o",
    (elsewhere) => {
      const ties = split([dbFinding("a", covered), dbFinding("a", elsewhere)]);
      expect(ties?.[0]).toEqual({ shim: 0, per_item: 1 });
    },
  );

  test("the two sum to the items of each confidence", () => {
    const findings = Array.from({ length: 60 }, (_, i) =>
      dbFinding(`f${i % 17}`, {
        ...(i % 3 === 0 ? covered : {}),
        severity: i % 5 === 0 ? "needs-redesign" : "needs-replacement",
        confidence: i % 4 === 0 ? "possible" : "certain",
      }),
    );
    for (const entry of area(scoreOf(findings), "database").ties ?? []) {
      const items = Object.values(entry.severities).reduce((a, b) => a + b, 0);
      expect((entry.resolutions?.shim ?? 0) + (entry.resolutions?.per_item ?? 0)).toBe(items);
    }
  });
});
