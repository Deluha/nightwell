// The files `nightwell shims` writes for one selection, as names and texts; nothing here touches a disk.
import { canonicalJson } from "../model/canonical.ts";
import type { ShimOutput } from "../model/shim.ts";
import { emitShim } from "./emit.ts";
import type { ShimSet } from "./load.ts";
import type { Selection } from "./select.ts";

export const OUTPUT_INDEX = "index.json";

/** A script of this or of any earlier selection, by its name. */
export const SCRIPT_FILE = /^\d{2}-[a-z0-9-]+\.(?:apply|remove)\.sql$/;

/** The names of a shim's two scripts; the number is its place in the shipped index. */
function scriptNames({ shims }: ShimSet, id: string): { apply: string; remove: string } {
  const number = String(shims.findIndex((shim) => shim.id === id) + 1).padStart(2, "0");
  return { apply: `${number}-${id}.apply.sql`, remove: `${number}-${id}.remove.sql` };
}

/** Every name some selection could write. */
export function possibleNames(set: ShimSet): string[] {
  return [...set.shims.flatMap(({ id }) => Object.values(scriptNames(set, id))), OUTPUT_INDEX];
}

export interface WritePlan {
  /** In the order to write them: the index last. */
  files: { name: string; text: string }[];
  output: ShimOutput;
}

export function planShims(
  set: ShimSet,
  selection: Selection,
  run: { version: string; coverageComplete: boolean },
): WritePlan {
  const files: WritePlan["files"] = [];
  const shims = selection.selected.flatMap(({ id, because }) => {
    const shim = set.shims.find((one) => one.id === id);
    if (shim === undefined) return [];
    const { apply, remove } = emitShim(set, id, selection.inputs);
    const names = scriptNames(set, id);
    files.push({ name: names.apply, text: apply }, { name: names.remove, text: remove });
    const { version, title, stage } = shim;
    return [{ id, version, title, stage, ...names, because }];
  });
  const output: ShimOutput = {
    schema_version: 1,
    tool: { name: "nightwell", version: run.version },
    shims,
    omitted: selection.omitted,
    coverage_complete: run.coverageComplete,
  };
  files.push({ name: OUTPUT_INDEX, text: canonicalJson(output) });
  return { files, output };
}
