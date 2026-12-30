// The encoders both Markdown outputs use. A value of the scan stands in a code span, so it can make no
// link, image, HTML or mention; other text is escaped (R10).
import { encodeForTerminal as encode, linkable } from "./encode.ts";

/** A code span whose fence is longer than any run of backticks in the value. */
export function codeSpan(value: string): string {
  const text = encode(value);
  const longest = (text.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
  const fence = "`".repeat(longest + 1);
  // One space on each side is dropped again by the reader.
  const pad = text === "" || /^[` ]|[` ]$/.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

// A word a reader could turn into a link or a mention whatever is escaped in it.
const LINKED = /:\/\/|www\.|@[a-z0-9]/i;

const escaped = (text: string): string => encode(text).replace(/[\\`*_[\]<>#~!|@&]/g, "\\$&");

// Each word is tested by itself: one pattern around the marker would be quadratic in a long word.
export const prose = (text: string): string =>
  text
    .split(/(\s+)/)
    .map((word) => (LINKED.test(word) ? codeSpan(word) : escaped(word)))
    .join("");

/**
 * An encoded line as the start of a paragraph or of a list item, where it must open no block: a
 * list, a rule, a heading underline, or indented code. The other markers are escaped in all text.
 */
export function asBlockText(line: string): string {
  // A reader takes the reference for a space only after it has found the blocks.
  if (line.startsWith(" ")) return `&#32;${line.slice(1)}`;
  return line.replace(/^(?=[-+=])/, "\\").replace(/^(\d{1,9})(?=[.)](?: |$))/, "$1\\");
}

export function markdownLink(label: string, url: string): string {
  // A blank label would make a link nobody can see.
  const own = label === url || label.trim() === "";
  if (!linkable(url)) return own ? codeSpan(url) : `${prose(label)} (${codeSpan(url)})`;
  // A reader decodes character references in a destination and in a bare `<address>` alike, so an
  // address holding `&` takes the labelled form, where `&amp;` stands for it.
  if (own && !url.includes("&")) return `<${url}>`;
  const destination = url.replaceAll("&", "&amp;");
  return `[${own ? codeSpan(url) : prose(label)}](<${destination}>)`;
}
