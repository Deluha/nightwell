// Every committed snapshot, offline: it parses, is fixed in time, was taken on its major, holds no
// canary in any form (the live tests check fresh collections; this checks the file), has its
// provenance, and the built-in pack analyses it against the platform inventory of its image.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { analyze, loadRulePack, parseSnapshot } from "../../src/index.ts";
import { CREATED_AT, pinnedImages, SNAPSHOT_VARIANTS } from "./paths.ts";

const canaries = (
  JSON.parse(readFileSync("fixture/canaries.json", "utf8")) as { canaries: { value: string }[] }
).canaries.map((canary) => canary.value);

describe.each(Object.values(SNAPSHOT_VARIANTS))(
  "the committed PostgreSQL $major snapshot",
  (variant) => {
    const text = readFileSync(variant.snapshot, "utf8");
    const snapshot = parseSnapshot(text);

    test("parses, has a fixed creation time and was taken on its major", () => {
      expect(snapshot.header.created_at).toBe(CREATED_AT);
      expect(Math.floor(snapshot.header.server_version_num / 10000)).toBe(variant.major);
      expect(snapshot.coverage.filter((entry) => entry.status !== "complete")).toEqual([]);
    });

    test("holds no canary, in raw or encoded form", () => {
      expect(canaries.length).toBeGreaterThan(0);
      for (const value of canaries) {
        const forms = [
          value,
          Buffer.from(value).toString("base64"),
          Buffer.from(value).toString("base64url"),
          encodeURIComponent(value),
          value.toLowerCase(),
        ];
        for (const form of forms) expect(text, form).not.toContain(form);
      }
    });

    test("has its provenance beside it, naming its image", () => {
      const provenance = JSON.parse(readFileSync(variant.provenance, "utf8")) as Record<
        string,
        unknown
      >;
      expect(Object.keys(provenance).sort()).toEqual([
        "cli_version",
        "command",
        "date",
        "images",
        "server_version_num",
        "tool_version",
      ]);
      expect(provenance["command"]).toBe(variant.command);
      expect(provenance["server_version_num"]).toBe(snapshot.header.server_version_num);
      expect((provenance["images"] as Record<string, string>)[variant.pin]).toBe(
        pinnedImages()[variant.pin],
      );
    });

    test("is analysed by the built-in pack against the inventory of its image", () => {
      const pack = loadRulePack();
      const image = pinnedImages()[variant.pin];
      expect(pack.manifest.verified_against.images).toContain(image);
      const inventory = pack.inventories?.find((candidate) => candidate.image === image);
      expect(inventory?.fingerprint.server_version_num).toBe(snapshot.header.server_version_num);
      const report = analyze(snapshot, pack);
      expect(report.platform?.deployment).toBe("self-hosted-or-local");
      expect(report.platform?.inventory).toBe("matched");
    });
  },
);
