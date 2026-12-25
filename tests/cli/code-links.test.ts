// An audit of a snapshot and code together: the report and the terminal name the object a call reaches.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { parseReport } from "../../src/index.ts";
import { relation } from "../engine/build.ts";
import { capture, completeSnapshot, tempDir } from "./harness.ts";

// Each test runs whole audits, which slow CI runners take seconds over.
vi.setConfig({ testTimeout: 30_000 });

const SOURCE = `import { createClient } from "@supabase/supabase-js";
const db = createClient(process.env.URL, process.env.KEY);
await db.from("cellars").select();
`;

function project(source = SOURCE, table = "cellars"): string {
  const root = tempDir();
  writeFileSync(join(root, "a.ts"), source);
  const snapshot = completeSnapshot();
  snapshot.relations = [relation("public", table)];
  writeFileSync(join(root, "snapshot.json"), JSON.stringify(snapshot));
  return root;
}

describe("an audit of a snapshot and code", () => {
  test("names the object in the report and in the verbose terminal report", async () => {
    const cwd = project();
    const args = ["audit", "--snapshot", join(cwd, "snapshot.json"), "--allow-gaps"];

    const json = await capture([...args, "--format", "json"], { cwd });
    expect(json.code).toBe(0);
    const linked = parseReport(json.out).findings.filter((finding) => finding.reaches);
    expect(linked.map(({ rule_id, reaches }) => [rule_id, reaches])).toEqual([
      [
        "code.data.query",
        { kind: "table", schema: "public", name: "cellars", signature: null, parent: null },
      ],
    ]);

    const verbose = await capture([...args, "--format", "terminal", "--verbose"], { cwd });
    expect(verbose.out).toContain("reaches table public.cellars");
    const short = await capture([...args, "--format", "terminal"], { cwd });
    expect(short.out).not.toContain("reaches table");
  });

  test("encodes a hostile name on the terminal", async () => {
    // A control character gives no link at all; a bidirectional override does, and is encoded.
    const name = "cel\u202elars";
    const cwd = project(SOURCE.replace('"cellars"', JSON.stringify(name)), name);
    const args = ["audit", "--snapshot", join(cwd, "snapshot.json"), "--allow-gaps"];
    const verbose = await capture([...args, "--format", "terminal", "--verbose"], { cwd });
    expect(verbose.out).toContain("reaches table public.cel");
    expect(verbose.out).not.toContain("\u202e");
  });

  test("names no object without a database", async () => {
    const cwd = project();
    const json = await capture(["audit", "--allow-gaps", "--format", "json"], {
      cwd,
    });
    expect(json.code).toBe(0);
    expect(json.out).not.toContain('"reaches"');
  });
});
