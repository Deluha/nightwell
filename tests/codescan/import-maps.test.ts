import { describe, expect, test } from "vitest";
import {
  MAX_MAP_ENTRIES,
  parseImportMap,
  parsePackageSpecifier,
  resolveSpecifier,
  type ImportMap,
} from "../../src/codescan/import-maps.ts";
import { MAX_FILE_BYTES } from "../../src/codescan/walk.ts";
import { fuzzed, timed } from "./fuzzing.ts";

function read(text: string, path = "fn/deno.json"): ImportMap {
  const result = parseImportMap(text, path);
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

describe("parseImportMap", () => {
  test("reads comments and trailing commas, leaving strings as they are", () => {
    const map = read(`\uFEFF{
      // a comment
      "imports": {
        "a": "https://host.invalid//x?y=/*z*/", /* another */
        "b\\"//": "npm:b@1",
        "c": ",}",
      },
    }`);
    expect([...map.imports]).toEqual([
      ["a", "https://host.invalid//x?y=/*z*/"],
      ['b"//', "npm:b@1"],
      ["c", ",}"],
    ]);
  });

  test("gives the importMap pointer as a project path, or says it leaves the project", () => {
    const pointer = (value: string) => read(JSON.stringify({ importMap: value })).importMap;
    expect(pointer("./maps/import_map.json")).toEqual({
      kind: "project",
      path: "fn/maps/import_map.json",
    });
    expect(pointer("../import_map.json")).toEqual({ kind: "project", path: "import_map.json" });
    for (const value of ["../../x.json", "/etc/x.json", "https://host.invalid/x.json", "C:\\x"]) {
      expect(pointer(value)).toEqual({ kind: "outside" });
    }
    expect(read("{}").importMap).toBeNull();
  });

  test.each([
    ["{", "it is not valid JSON"],
    ["[1]", "it is not an object"],
    ["{,}", "it is not valid JSON"],
    ["[,]", "it is not valid JSON"],
    ['{"imports":[]}', "its import map is not an object"],
    ['{"scopes":{"./a/":1}}', "its import map is not an object"],
    ["/* open", "a comment is not closed"],
    ["[".repeat(200_000), "it nests deeper than 64 levels"],
    [" ".repeat(MAX_FILE_BYTES + 1), "the file is over 2 MiB"],
    [
      JSON.stringify({
        imports: Object.fromEntries(
          Array.from({ length: MAX_MAP_ENTRIES + 1 }, (_, i) => [i, "x"]),
        ),
      }),
      "its import map has too many entries",
    ],
  ])("refuses malformed input (%#)", (text, reason) => {
    expect(timed(() => parseImportMap(text, "deno.json"))).toEqual({ ok: false, reason });
  });
});

describe("resolveSpecifier", () => {
  const map = read(
    JSON.stringify({
      imports: {
        sdk: "npm:@acme/sdk@^2",
        "lib/": "./lib/",
        "lib/deep/": "npm:/deep@1/",
        "lib/deep/one": "jsr:@acme/one@1.2.3",
        out: "../../x.ts",
        root: "/x.ts",
        "noslash/": "./file.ts",
        constructor: "npm:c@1",
      },
      scopes: {
        "./": { sdk: "npm:@acme/sdk@3" },
        "./old/": { sdk: "npm:@acme/sdk@1" },
        "./one.ts": { sdk: "npm:@acme/sdk@0" },
        "https://host.invalid/": { sdk: "never" },
      },
    }),
  );
  const at = (specifier: string, referrer = "other/a.ts") =>
    resolveSpecifier(map, specifier, referrer);
  const external = (target: string) => ({ kind: "external", target });

  test("takes an exact key, then the longest prefix", () => {
    expect(at("sdk")).toEqual(external("npm:@acme/sdk@^2"));
    expect(at("lib/a/b.ts")).toEqual({ kind: "path", path: "fn/lib/a/b.ts" });
    expect(at("lib/deep/two")).toEqual(external("npm:/deep@1/two"));
    expect(at("lib/deep/one")).toEqual(external("jsr:@acme/one@1.2.3"));
    expect(at("constructor")).toEqual(external("npm:c@1"));
  });

  test("applies the scopes that cover the referrer first, the longest first", () => {
    expect(at("sdk", "fn/index.ts")).toEqual(external("npm:@acme/sdk@3"));
    expect(at("sdk", "fn/old/index.ts")).toEqual(external("npm:@acme/sdk@1"));
    expect(at("sdk", "fn/one.ts")).toEqual(external("npm:@acme/sdk@0"));
    expect(at("lib/x", "fn/old/index.ts")).toEqual({ kind: "path", path: "fn/lib/x" });
  });

  test("says when a target leaves the project, and nothing for what it does not map", () => {
    expect(at("out")).toEqual({ kind: "outside" });
    expect(at("root")).toEqual({ kind: "outside" });
    for (const specifier of ["sdk/x", "noslash/y", "toString", "__proto__", "./sdk", "lib"]) {
      expect(at(specifier)).toBeNull();
    }
    expect(timed(() => at("a/".repeat(100_000)))).toBeNull();
  });
});

describe("parsePackageSpecifier", () => {
  test.each([
    ["npm:pkg@1.2.3", "npm", "pkg", "1.2.3", ""],
    ["npm:@acme/sdk@^2/auth", "npm", "@acme/sdk", "^2", "auth"],
    ["npm:/@acme/sdk@2/", "npm", "@acme/sdk", "2", ""],
    ["jsr:@acme/sdk@0.1.0", "jsr", "@acme/sdk", "0.1.0", ""],
    ["npm:pkg", "npm", "pkg", null, ""],
    ["npm:pkg@https:", "npm", "pkg", null, ""],
  ])("reads %s", (specifier, registry, name, version, subpath) => {
    expect(parsePackageSpecifier(specifier)).toEqual({ registry, name, version, subpath });
  });

  test.each(["pkg", "npm:", "npm:@acme", "jsr:@", "https://x", `npm:${"a".repeat(3000)}`])(
    "gives nothing for %s",
    (specifier) => {
      expect(parsePackageSpecifier(specifier)).toBeNull();
    },
  );
});

test("fuzz", () => {
  const pieces = ["{", "}", ",", ":", '"imports"', '"scopes"', '"./"', '"a/"', "//", "/*", "*/"];
  for (const text of fuzzed(5, [...pieces, '"', "\n", "npm:", "@"], 2000)) {
    const result = timed(() => parseImportMap(text, "deno.json"));
    if (result.ok) timed(() => resolveSpecifier(result.value, text, "a.ts"));
    timed(() => parsePackageSpecifier(`npm:${text}`));
  }
});
