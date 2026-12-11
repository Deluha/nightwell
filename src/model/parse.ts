import { InputFormatError } from "./errors.ts";
import type { AuditReport } from "./report.ts";
import type { SchemaName } from "./schemas.ts";
import type { CatalogSnapshot } from "./snapshot.ts";
import { DEFAULT_MAX_DEPTH, validateDocument } from "./validate.ts";

export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/** The document limit as worded in a message, derived from the byte limit. */
export const MAX_DOCUMENT_TEXT = `${String(MAX_DOCUMENT_BYTES / (1024 * 1024))} MiB`;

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
function parseDocument(text: string, name: Extract<SchemaName, "snapshot" | "report">): unknown {
  if (Buffer.byteLength(text, "utf8") > MAX_DOCUMENT_BYTES) {
    throw new InputFormatError(`The ${name} is larger than ${MAX_DOCUMENT_TEXT}.`, null, []);
  }
  if (nesting(text) > DEFAULT_MAX_DEPTH) {
    throw new InputFormatError(
      `The ${name} nests deeper than ${DEFAULT_MAX_DEPTH} levels.`,
      null,
      [],
    );
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new InputFormatError(`The ${name} is not valid JSON.`, null, []);
  }
  const problems = validateDocument(name, document);
  if (problems.length > 0) {
    throw new InputFormatError(`The ${name} does not match its schema.`, null, problems);
  }
  return document;
}

export function parseSnapshot(text: string): CatalogSnapshot {
  return parseDocument(text, "snapshot") as CatalogSnapshot;
}

export function parseReport(text: string): AuditReport {
  return parseDocument(text, "report") as AuditReport;
}
