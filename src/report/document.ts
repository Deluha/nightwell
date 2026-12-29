// The report as a document: what the HTML and Markdown forms say, before either encodes it. An
// inline's kind decides how it looks, never whether it is encoded: both forms encode every one.
import type { FeatureArea } from "../model/areas.ts";
import type { Confidence, Severity, TieKind } from "../model/enumerations.ts";

export type Inline =
  /** Wording of this tool, its rule packs or its plan data. */
  | { kind: "text"; value: string }
  /** A value that came from outside the process. */
  | { kind: "code"; value: string }
  /** A link where the address allows one (https only); a label equal to the address shows it. */
  | { kind: "link"; label: string; url: string };

export type Phrase = readonly Inline[];

export const textInline = (value: string): Inline => ({ kind: "text", value });
export const codeInline = (value: string): Inline => ({ kind: "code", value });
export const linkInline = (label: string, url: string): Inline => ({ kind: "link", label, url });

export interface ListItem {
  content: Phrase;
  items?: ListItem[];
  /** The items below are subjects of a rule, of which a short form lists the first only. */
  subjects?: true;
}

/** What a finding's row can be filtered by. */
export interface RowFacets {
  area: FeatureArea;
  severity: Severity;
  confidence: Confidence;
  tieKind: TieKind | null;
}

export interface TableRow {
  /** The first cell heads the row. */
  cells: Phrase[];
  facets?: RowFacets;
}

export interface TableModel {
  caption: Phrase;
  head: string[];
  rows: TableRow[];
  /** The indexes of the columns that hold numbers. */
  numeric: number[];
}

export interface StepEntry {
  title: Phrase;
  items: ListItem[];
}

export type DocumentBlock =
  | { kind: "paragraph"; content: Phrase; warning?: true }
  | { kind: "list"; items: ListItem[] }
  | { kind: "table"; table: TableModel }
  | { kind: "heading"; level: 2 | 3 | 4; title: Phrase }
  /** The findings of one rule; its table's rows are the subjects. */
  | { kind: "group"; title: Phrase; facts: ListItem[]; table: TableModel }
  /** Plan steps, each under a heading one level below the block before them. */
  | { kind: "steps"; steps: StepEntry[] };

export const paragraph = (...content: Inline[]): DocumentBlock => ({ kind: "paragraph", content });
export const say = (sentence: string): DocumentBlock => paragraph(textInline(sentence));
export const list = (items: ListItem[]): DocumentBlock => ({ kind: "list", items });
export const sentences = (lines: readonly string[]): DocumentBlock =>
  list(lines.map((line) => ({ content: [textInline(line)] })));

export interface ReportSection {
  id: string;
  title: string;
  blocks: DocumentBlock[];
}

export interface ReportDocument {
  title: string;
  intro: DocumentBlock[];
  sections: ReportSection[];
}
