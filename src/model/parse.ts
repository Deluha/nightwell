import { baselineProblems, type Baseline } from "./baseline.ts";
import { configProblems, MAX_CONFIG_BYTES, type Config } from "./config.ts";
import { InputFormatError } from "./errors.ts";
import type { AuditReport } from "./report.ts";
import type { SchemaName } from "./schemas.ts";
import type { CatalogSnapshot } from "./snapshot.ts";
import { DEFAULT_MAX_DEPTH, validateDocument } from "./validate.ts";

export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/** The document limit as worded in a message, derived from the byte limit. */
export const MAX_DOCUMENT_TEXT = `${String(MAX_DOCUMENT_BYTES / (1024 * 1024))} MiB`;

/** What a message calls each parsed document, and the most bytes of its text. */
const DOCUMENTS = {
  snapshot: { noun: "snapshot", maxBytes: MAX_DOCUMENT_BYTES, limit: MAX_DOCUMENT_TEXT },
  report: { noun: "report", maxBytes: MAX_DOCUMENT_BYTES, limit: MAX_DOCUMENT_TEXT },
  baseline: { noun: "gate baseline", maxBytes: MAX_DOCUMENT_BYTES, limit: MAX_DOCUMENT_TEXT },
  config: {
    noun: "configuration file",
    maxBytes: MAX_CONFIG_BYTES,
    limit: `${String(MAX_CONFIG_BYTES / 1024)} KiB`,
  },
} as const;

const OPENERS = new Set(["{", "["]);
const CLOSERS = new Set(["}", "]"]);

/** The deepest bracket nesting of JSON text, counted without parsing it; strings are skipped. */
function nesting(text: string): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const character = text.charAt(i);
    if (inString) {
      if (character === "\\") i++;
      else if (character === '"') inString = false;
    } else if (character === '"') {
      inString = true;
    } else if (OPENERS.has(character)) {
      deepest = Math.max(deepest, ++depth);
    } else if (CLOSERS.has(character)) {
      depth--;
    }
  }
  return deepest;
}

// Every message is fixed text: nothing of the input, which may be hostile, is repeated (R10).
function parseDocument(text: string, name: keyof typeof DOCUMENTS & SchemaName): unknown {
  const { noun, maxBytes, limit } = DOCUMENTS[name];
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new InputFormatError(`The ${noun} is larger than ${limit}.`, null, []);
  }
  if (nesting(text) > DEFAULT_MAX_DEPTH) {
    throw new InputFormatError(
      `The ${noun} nests deeper than ${DEFAULT_MAX_DEPTH} levels.`,
      null,
      [],
    );
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new InputFormatError(`The ${noun} is not valid JSON.`, null, []);
  }
  const problems = validateDocument(name, document);
  if (problems.length > 0) {
    throw new InputFormatError(`The ${noun} does not match its schema.`, null, problems);
  }
  return document;
}

export function parseSnapshot(text: string): CatalogSnapshot {
  return parseDocument(text, "snapshot") as CatalogSnapshot;
}

export function parseReport(text: string): AuditReport {
  return parseDocument(text, "report") as AuditReport;
}

export function parseConfig(text: string): Config {
  const config = parseDocument(text, "config") as Config;
  const problems = configProblems(config);
  if (problems.length > 0) {
    throw new InputFormatError("The configuration file does not match its schema.", null, problems);
  }
  return config;
}

export function parseBaseline(text: string): Baseline {
  const baseline = parseDocument(text, "baseline") as Baseline;
  const problems = baselineProblems(baseline);
  if (problems.length > 0) {
    throw new InputFormatError("The gate baseline does not match its schema.", null, problems);
  }
  return baseline;
}
