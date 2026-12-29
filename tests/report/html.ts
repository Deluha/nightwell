// A strict reader of the HTML report: it takes only the tags and attributes listed here, so that
// anything else, such as markup a value brought with it, fails.
const TAGS: Record<string, readonly string[]> = {
  html: ["lang"],
  head: [],
  meta: ["charset", "http-equiv", "content", "name"],
  title: [],
  style: [],
  script: [],
  body: [],
  header: [],
  nav: ["aria-label"],
  main: ["id", "tabindex"],
  footer: [],
  section: ["id", "aria-labelledby", "class"],
  h1: [],
  h2: ["id"],
  h3: [],
  h4: [],
  p: ["class", "aria-live"],
  ul: [],
  li: [],
  a: ["href", "class", "rel"],
  code: [],
  div: ["class", "role", "aria-labelledby", "tabindex", "hidden"],
  table: [],
  caption: ["id"],
  thead: [],
  tbody: [],
  tr: ["data-area", "data-severity", "data-confidence", "data-tie-kind"],
  th: ["scope", "class"],
  td: ["class"],
  label: ["for"],
  select: ["id", "name"],
  option: ["value"],
  button: ["type"],
};
const VOID = new Set(["meta"]);
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

export interface Element {
  tag: string;
  attributes: Record<string, string>;
}

export interface Page {
  elements: Element[];
  /** The text of the elements, decoded, the style and the script apart. */
  text: string;
  raw: { style: string[]; script: string[] };
}

function decode(text: string): string {
  if (/[<>"']/.test(text) || /&(?!(?:amp|lt|gt|quot|#39);)/.test(text)) {
    throw new Error(`text that is not encoded: ${text.slice(0, 80)}`);
  }
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? "");
}

export function readHtml(html: string): Page {
  const page: Page = { elements: [], text: "", raw: { style: [], script: [] } };
  const open: string[] = [];
  const doctype = "<!doctype html>\n";
  if (!html.startsWith(doctype)) throw new Error("no doctype");
  let at = doctype.length;
  while (at < html.length) {
    if (html[at] !== "<") {
      const next = html.indexOf("<", at);
      const end = next < 0 ? html.length : next;
      page.text += decode(html.slice(at, end));
      at = end;
      continue;
    }
    const closing = /^<\/([a-z0-9]+)>/.exec(html.slice(at, at + 20));
    if (closing !== null) {
      if (open.pop() !== closing[1]) throw new Error(`unmatched ${closing[0]}`);
      at += closing[0].length;
      continue;
    }
    const start = /^<([a-z0-9]+)((?: [a-z0-9-]+(?:="[^"<>]*")?)*)\s*>/.exec(
      html.slice(at, at + 2000),
    );
    const tag = start?.[1] ?? "";
    const allowed = TAGS[tag];
    if (start === null || allowed === undefined) {
      throw new Error(`not an allowed tag: ${html.slice(at, at + 80)}`);
    }
    const attributes: Record<string, string> = {};
    for (const [, name = "", value] of (start[2] ?? "").matchAll(/ ([a-z0-9-]+)(="[^"]*")?/g)) {
      if (!allowed.includes(name) || name in attributes) throw new Error(`${tag} takes no ${name}`);
      const written = value === undefined ? "" : value.slice(2, -1);
      // The policy quotes its sources: the page's own text, the one value written as it stands.
      attributes[name] = name === "content" && tag === "meta" ? written : decode(written);
    }
    page.elements.push({ tag, attributes });
    at += start[0].length;
    if (tag === "style" || tag === "script") {
      const end = at + html.slice(at).search(new RegExp(`</${tag}`, "i"));
      // A browser ends the element at any spelling of the closing tag; the page writes only this one.
      if (!html.startsWith(`</${tag}>`, end)) throw new Error(`${tag} is not closed`);
      page.raw[tag].push(html.slice(at, end));
      at = end + tag.length + 3;
    } else if (!VOID.has(tag)) {
      open.push(tag);
    }
  }
  if (open.length > 0) throw new Error(`left open: ${open.join(", ")}`);
  return page;
}
