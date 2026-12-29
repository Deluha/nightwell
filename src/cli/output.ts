import type { ListingFormat, OutputFormat } from "../model/enumerations.ts";
import type { RenderOptions } from "../model/report.ts";
import type { Arguments } from "./args.ts";
import type { Io } from "./io.ts";

/** The form asked for; else the terminal summary for a person at a terminal, else JSON. */
export function chooseFormat(args: Arguments, io: Io): OutputFormat {
  if (args.format !== undefined) return args.format;
  return io.outIsTty === true && args.out === undefined ? "terminal" : "json";
}

/** The same choice for a listing, whose flag takes no other form. */
export function chooseListingFormat(args: Arguments, io: Io): ListingFormat {
  return chooseFormat(args, io) === "terminal" ? "terminal" : "json";
}

/**
 * Colour never goes into a file. Otherwise the last of --color and --no-color decides; then
 * FORCE_COLOR (set, not "0") forces it on, NO_COLOR (set) and TERM=dumb turn it off, and the stream
 * decides last.
 */
export function useColor(args: Arguments, io: Io): boolean {
  if (args.out !== undefined) return false;
  if (args.color !== undefined) return args.color;
  const force = io.env["FORCE_COLOR"];
  if (force !== undefined && force !== "" && force !== "0") return true;
  const none = io.env["NO_COLOR"];
  if (none !== undefined && none !== "") return false;
  if (io.env["TERM"] === "dumb") return false;
  return io.outIsTty === true;
}

export function renderOptions(args: Arguments, io: Io): RenderOptions {
  return { color: useColor(args, io), verbose: args.verbose };
}
