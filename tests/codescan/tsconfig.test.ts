import { describe, expect, test } from "vitest";
import {
  effectiveAliases,
  MAX_ALIASES,
  MAX_ALIAS_TARGETS,
  MAX_EXTENDS,
  parseTsConfig,
  type ConfigProblem,
  type TsConfig,
} from "../../src/codescan/tsconfig.ts";

const config = (value: unknown): TsConfig => {
  const read = parseTsConfig(JSON.stringify(value));
  if (!read.ok) throw new Error(read.reason);
  return read.value;
};

function resolve(files: Record<string, unknown>, path = "tsconfig.json") {
  const problems: ConfigProblem[] = [];
  const load = (name: string) => (name in files ? config(files[name]) : undefined);
  const aliases = effectiveAliases(path, load, (problem) => problems.push(problem));
  return { aliases, problems };
}

describe("parseTsConfig", () => {
  test("reads comments, trailing commas and both forms of extends", () => {
    const read = parseTsConfig(
      `{ // c\n "extends": "./a", "compilerOptions": { "baseUrl": ".", }, }`,
    );
    expect(read).toEqual({ ok: true, value: { extends: ["./a"], baseUrl: ".", paths: null } });
    expect(config({ extends: ["./a", 1, "./b"] }).extends).toEqual(["./a", "./b"]);
  });

  test("puts an exact key first, then the longest prefix, and drops two stars", () => {
    const paths = { "*": ["x"], "@/a/*": ["a"], "@/*": ["b"], exact: ["c"], "*/*": ["d"] };
    expect(config({ compilerOptions: { paths } }).paths?.map((one) => one.prefix)).toEqual([
      "exact",
      "@/a/",
      "@/",
      "",
    ]);
  });

  test("refuses what is over a cap, or no object", () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_ALIASES + 1 }, (_, i) => [`k${i}`, []]),
    );
    const long = { k: Array<string>(MAX_ALIAS_TARGETS + 1).fill("a") };
    for (const value of [
      { compilerOptions: { paths: many } },
      { compilerOptions: { paths: long } },
      [],
    ]) {
      expect(parseTsConfig(JSON.stringify(value)).ok).toBe(false);
    }
    expect(parseTsConfig("{").ok).toBe(false);
  });
});

describe("effectiveAliases", () => {
  test("merges a chain, each path against the file that says it", () => {
    const { aliases, problems } = resolve(
      {
        "app/tsconfig.json": {
          extends: "../base/b",
          compilerOptions: { paths: { "@/*": ["./*"] } },
        },
        "base/b.json": { compilerOptions: { baseUrl: "src", paths: { "~/*": ["*"] } } },
      },
      "app/tsconfig.json",
    );
    expect(problems).toEqual([]);
    expect(aliases).toMatchObject({ baseUrl: "base/src", pathsBase: "base/src" });
    expect(aliases.paths.map((one) => one.prefix)).toEqual(["@/"]);
  });

  test("says what it could not follow and stays inside the project", () => {
    const { aliases, problems } = resolve({
      "tsconfig.json": {
        extends: ["pack", "./gone", "../out"],
        compilerOptions: { baseUrl: "/abs" },
      },
    });
    expect(problems).toEqual(["missing", "outside"]);
    expect(aliases.baseUrl).toBeNull();
  });

  test.each([
    "/repo/base.json",
    "C:/x",
    "C:\\x",
    "c:x",
    "\\\\host\\x",
    "\\x",
    "..\\base.json",
    ".\\base.json",
    "./a\\b",
    "./a\0b",
  ])("reports the path %j and neither opens nor locates it", (extended) => {
    const opened: string[] = [];
    const problems: ConfigProblem[] = [];
    effectiveAliases(
      "app/tsconfig.json",
      (name) => {
        opened.push(name);
        return name === "app/tsconfig.json" ? config({ extends: extended }) : undefined;
      },
      (problem) => problems.push(problem),
      () => expect.unreachable(),
    );
    expect(problems).toEqual(["outside"]);
    expect(opened).toEqual(["app/tsconfig.json"]);
  });

  test("reads a package the locator places in the project, against its own directory", () => {
    const files: Record<string, unknown> = {
      "tsconfig.json": { extends: ["@x/elsewhere", "@w/base"] },
      "p/base/tsconfig.json": { compilerOptions: { paths: { "@/*": ["./src/*"] } } },
    };
    const aliases = effectiveAliases(
      "tsconfig.json",
      (name) => (name in files ? config(files[name]) : undefined),
      () => expect.unreachable(),
      (specifier) => (specifier === "@w/base" ? "p/base/tsconfig.json" : null),
    );
    expect(aliases.pathsBase).toBe("p/base");
    expect(aliases.paths).toHaveLength(1);
  });

  test("drops an alias target with more than one `*`", () => {
    const read = parseTsConfig(`{ "compilerOptions": { "paths": { "a/*": ["*/*", "src/*"] } } }`);
    expect(read).toMatchObject({ value: { paths: [{ targets: ["src/*"] }] } });
  });

  test("ends a loop and a chain that is too long", () => {
    expect(resolve({ "tsconfig.json": { extends: "./tsconfig.json" } }).problems).toEqual([]);
    const chain = Object.fromEntries(
      Array.from({ length: MAX_EXTENDS + 1 }, (_, i) => [
        `${i}.json`,
        { extends: `./${i + 1}.json` },
      ]),
    );
    expect(resolve(chain, "0.json").problems).toEqual(["limit"]);
  });
});
