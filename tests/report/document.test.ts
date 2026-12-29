// The HTML and Markdown reports: goldens, hostile values, links, the policy, and the styles.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { loadCodeReport } from "../../scripts/lib/variants.ts";
import { analyze, loadRulePack, render, type AuditReport } from "../../src/index.ts";
import { subjectDisplay } from "../../src/model/finding.ts";
import { encodeForHtml, encodeForTerminal } from "../../src/report/encode.ts";
import { documentOf } from "../../src/report/sections.ts";
import { expectGolden } from "./golden.ts";
import { readHtml } from "./html.ts";
import { primaryReport } from "./primary.ts";

const WHEN = "2026-12-02T00:00:00.000Z";
const pinned = (report: AuditReport): AuditReport => ({ ...report, created_at: WHEN });

const html = (report: AuditReport): string => render(report, "html");
const markdown = (report: AuditReport, verbose = false): string =>
  render(report, "markdown", { verbose });

let joined: AuditReport;
let codeOnly: AuditReport;
beforeAll(async () => {
  const pack = loadRulePack();
  joined = pinned({ ...(await loadCodeReport(pack)).report, label: "local" });
  codeOnly = pinned((await loadCodeReport(pack, false)).report);
}, 60_000);

function incomplete(): AuditReport {
  const report = primaryReport();
  report.inputs.database = "incomplete";
  report.coverage = [
    ...report.coverage,
    { query: "relations", status: "no-privilege", rows: 0, detail: "permission denied" },
  ];
  return pinned(report);
}

const cases: [string, () => AuditReport][] = [
  ["primary", () => pinned(primaryReport())],
  ["code-only", () => codeOnly],
  ["nothing-scanned", () => pinned(analyze(null, loadRulePack()))],
  ["incomplete", incomplete],
];

/** Every field a report can carry, filled: what the primary report leaves out is added. */
function full(): AuditReport {
  const report = structuredClone(joined);
  const [first, second] = report.findings;
  if (first === undefined || second === undefined) throw new Error("no findings");
  first.suppression = { reason: "kept for now", by: "inline", expires: null, expired: false };
  second.suppression = { reason: "was kept", expires: "2026-01-01", expired: true };
  report.config = {
    path: "nightwell.config.json",
    digest: `sha256:${"0".repeat(64)}`,
    rules_off: [{ id: "db.vault.secret", reason: "not used" }],
  };
  report.pack.external = [{ name: "extra", version: "1", digest: `sha256:${"1".repeat(64)}` }];
  report.tls = "unverified";
  report.coverage = [
    ...report.coverage,
    { query: "relations", status: "no-privilege", rows: 0, detail: "permission denied" },
  ];
  report.installed_shims = [
    {
      id: "auth-helpers",
      version: 1,
      shipped_version: 2,
      state: "outdated",
      dependents: [first.subject],
    },
  ];
  return report;
}

const sectionTitles = (page: string): string[] =>
  [...page.matchAll(/<h2 id="[a-z-]+-title">([^<]*)<\/h2>/g)].map((match) => match[1] ?? "");

describe("the HTML and Markdown reports", () => {
  test.each(cases)("match their golden files: %s", (name, report) => {
    expectGolden(`tests/golden/report-html-${name}.txt`, html(report()));
    expectGolden(`tests/golden/report-markdown-${name}.txt`, markdown(report()));
  });

  test("hold the same sections in the same order", () => {
    const expected = [
      "Summary",
      "Inputs and coverage gaps",
      "Not assessed",
      "Scores",
      "Findings",
      "Migration plan",
      "Compatibility shims",
      "Suppressions",
      "Method",
      "What a tie is",
      "Independence",
    ];
    for (const report of [...cases.map(([, make]) => make()), full()]) {
      expect(sectionTitles(html(report))).toEqual(expected);
      const written = [...markdown(report).matchAll(/^## (.*)$/gm)].map((match) => match[1]);
      expect(written).toEqual(expected);
    }
  });

  test("are the same bytes for the same report, and colour and width change nothing", () => {
    for (const format of ["html", "markdown"] as const) {
      const text = render(full(), format);
      expect(render(full(), format, { color: true, width: 80 })).toBe(text);
    }
  });

  test("hold every finding without the script, the filters hidden", () => {
    const report = full();
    const text = html(report);
    const page = readHtml(text);
    const listed = report.findings.filter((f) => f.suppression?.expired !== false);
    for (const finding of listed) {
      const { location, subject } = finding;
      const name = location.input === "code" ? subject.name : subjectDisplay(subject);
      expect(text).toContain(`<code>${encodeForHtml(name)}</code>`);
    }
    const rows = page.elements.filter((e) => e.tag === "tr" && "data-area" in e.attributes);
    expect(rows).toHaveLength(listed.length);
    expect(
      page.elements.find((e) => e.attributes["class"] === "filters")?.attributes,
    ).toHaveProperty("hidden");
    expect(page.elements.filter((e) => e.tag === "select")).toHaveLength(4);
    expect(text).not.toContain("<details");
  });

  test("lists the first subjects of a rule in Markdown, every one with verbose", () => {
    const report = primaryReport();
    expect(markdown(report)).toContain("more not listed; --verbose lists all");
    expect(markdown(report, true)).not.toContain("more not listed");
  });

  test("leave out a findings column no row of the group fills", () => {
    const report = primaryReport();
    const rule = report.findings[0]?.rule_id;
    const own = report.findings.filter((finding) => finding.rule_id === rule);
    for (const finding of own) {
      finding.evidence.path = [];
      delete finding.reaches;
      delete finding.shim;
    }
    const table = () => {
      const blocks = documentOf(report).sections.flatMap((section) => section.blocks);
      const found = blocks.flatMap((block) =>
        block.kind === "group" &&
        block.table.caption.some((part) => part.kind === "code" && part.value === rule)
          ? [block.table]
          : [],
      );
      expect(found).toHaveLength(1);
      return found[0] ?? { head: [], rows: [] };
    };
    expect(table().head).toEqual(["Subject", "Confidence", "Place"]);

    expect(own.length).toBeGreaterThan(1);
    if (own[0] !== undefined) own[0].shim = "auth-helpers";
    const { head, rows } = table();
    expect(head).toEqual(["Subject", "Confidence", "Place", "Shim"]);
    expect(rows).toHaveLength(own.length);
    for (const row of rows) {
      expect(row.cells).toHaveLength(head.length);
      expect(row.facets).toBeDefined();
    }
    const filled = rows.map((row) => row.cells[3]).filter((cell) => cell?.length !== 0);
    expect(filled).toEqual([[{ kind: "code", value: "auth-helpers" }]]);
  });

  test("of a report without a score or a plan says so", () => {
    const report = primaryReport();
    delete report.score;
    delete report.plan;
    for (const text of [html(report), markdown(report)]) {
      expect(text).toContain("This report carries no score.");
      expect(text).toContain("This report carries no plan.");
    }
  });

  test("state the independence statement as the README does", () => {
    const flat = (text: string): string => text.replace(/[*_>]/g, "").replace(/\s+/g, " ");
    const shown = readHtml(html(primaryReport())).text;
    const start = shown.lastIndexOf("Independence");
    const statement =
      shown
        .slice(start + "Independence".length)
        .trim()
        .split("\n")[0] ?? "";
    expect(statement).toContain("Not affiliated");
    expect(flat(readFileSync("README.md", "utf8"))).toContain(flat(statement));
  });
});

// ---- hostile values ----

const PAYLOAD =
  'zzMARK<script>alert(1)</script>"><img src=x onerror=alert(1)></style></script>]]>```a`|b\\|c\n# h ![x](http://x) @name javascript:alert(1) www.x.test\u202e\u0007 &commat;x &rlm; &lt;b&gt; &#64;x';

// The keys whose values come from a closed enumeration of the tool's own.
const ENUMERATED = new Set(
  (
    "area areas category severity confidence tie_kind target kind status input fact_source deployment " +
    "inventory state by source basis wording tls options because facts band"
  ).split(" "),
);

/** The report with every string outside the enumerations that `pick` takes replaced. */
function poisoned(report: AuditReport, pick: (path: string) => boolean): AuditReport {
  const walk = (value: unknown, path: string, key: string): unknown => {
    if (typeof value === "string") {
      // The state of each input is enumerated too, under the input's own name.
      const closed = ENUMERATED.has(key) || path.startsWith(".inputs.");
      return !closed && pick(path) ? `${PAYLOAD}${value}` : value;
    }
    if (Array.isArray(value)) return value.map((entry) => walk(entry, `${path}[]`, key));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [name, walk(entry, `${path}.${name}`, name)]),
    );
  };
  return walk(report, "", "") as AuditReport;
}

function stringPaths(report: AuditReport): string[] {
  const paths = new Set<string>();
  poisoned(report, (path) => {
    paths.add(path);
    return false;
  });
  return [...paths];
}

/** The Markdown with its code spans and escaped characters taken out. */
function outsideCode(text: string): string {
  let kept = "";
  let at = 0;
  while (at < text.length) {
    if (text[at] === "\\" && /[!-/:-@[-`{-~]/.test(text[at + 1] ?? "")) {
      at += 2;
      continue;
    }
    const run = /^`+/.exec(text.slice(at))?.[0];
    if (run === undefined) {
      kept += text[at] ?? "";
      at += 1;
      continue;
    }
    const closing = new RegExp(`(?<!\`)${run}(?!\`)`).exec(text.slice(at + run.length));
    at += run.length + (closing === null ? 0 : closing.index + run.length);
    if (closing === null) kept += run;
  }
  return kept;
}

function checkMarkdown(text: string): void {
  let columns: number | null = null;
  for (const line of text.split("\n")) {
    // A reader decodes a character reference in either form of a destination, so a bare address
    // holds no `&` and a labelled one writes each as `&amp;`.
    const outside = outsideCode(line)
      .replace(/\]\(<https:\/\/[^\s<>]+>\)/g, (destination) => {
        expect(destination, line).not.toMatch(/&(?!amp;)/);
        return "]";
      })
      .replace(/<https:\/\/[^\s<>]+>/g, (address) => {
        expect(address, line).not.toContain("&");
        return "";
      });
    // Nor a character reference, which a reader would show as the character it names.
    expect(outside, line).not.toMatch(/<|!\[|@[a-z]|:\/\/|www\.|&#?[a-z0-9]+;/i);
    if (!line.startsWith("|")) {
      columns = null;
      continue;
    }
    // A table splits at every `|` no backslash escapes, code spans or not.
    const cells = line.replace(/\\\\/g, "").replace(/\\\|/g, "").split("|").length;
    columns ??= cells;
    expect(cells, line).toBe(columns);
  }
  // eslint-disable-next-line no-control-regex
  expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u202e]/);
}

function check(report: AuditReport): { html: string; markdown: string } {
  const page = readHtml(html(report));
  expect(page.raw.style).toHaveLength(1);
  expect(page.raw.script).toHaveLength(1);
  const attributes = page.elements.flatMap((e) => Object.entries(e.attributes));
  for (const [name, value] of attributes) {
    if (name === "href") expect(value).toMatch(/^(#[a-z-]+|https:\/\/[^\s<>"'`]+)$/);
  }
  const written = markdown(report, true);
  checkMarkdown(written);
  return { html: page.text, markdown: written };
}

describe("a hostile report", () => {
  test("adds no markup through any one string field", { timeout: 120_000 }, () => {
    const report = full();
    const paths = stringPaths(report);
    let shown = 0;
    for (const path of paths) {
      const { html: text, markdown: written } = check(poisoned(report, (p) => p === path));
      if (!text.includes("zzMARK")) continue;
      shown += 1;
      // What is shown is the whole value, as text: in HTML decoded, in Markdown inside or escaped.
      expect(text, path).toContain(encodeForTerminal(PAYLOAD.slice(0, 60)));
      expect(written, path).toContain("zzMARK");
    }
    expect(shown).toBeGreaterThan(40);
  });

  test("adds none through all of them at once", () => {
    const { html: text } = check(poisoned(full(), () => true));
    expect(text).toContain(encodeForTerminal(PAYLOAD));
  });

  test("makes no link of an address that is not a plain https one", () => {
    for (const url of [
      "javascript:alert(1)",
      "http://example.test/a",
      "data:text/html,x",
      "https://",
      "https://[",
      "https://a b",
      'https://example.test/"><x',
      "//example.test",
      "https://a@b/",
      "https://user:word@example.test/a",
      "https://@evil.test/",
      "https://:@evil.test/",
      "https:///@evil.test/",
    ]) {
      const report = primaryReport();
      for (const finding of report.findings) {
        finding.sources = [{ url, read: "2026-12-02" }];
      }
      for (const step of report.plan?.steps ?? []) step.sources = [{ url, read: "2026-12-02" }];
      for (const group of report.plan?.options ?? []) {
        for (const kind of group.kinds) for (const entry of kind.entries) entry.url = url;
      }
      const page = readHtml(html(report));
      const links = page.elements.filter((e) => e.tag === "a");
      expect(
        links.filter((e) => !e.attributes["href"]?.startsWith("#")),
        url,
      ).toEqual([]);
      const written = markdown(report);
      expect(written, url).not.toContain(`<${url}>`);
      checkMarkdown(written);
    }
  });
});

test("an address holding & makes no bare link", () => {
  const url = "https://example.test/&#x202e;moc&rlm;";
  const report = primaryReport();
  for (const finding of report.findings) finding.sources = [{ url, read: "2026-12-02" }];
  checkMarkdown(markdown(report, true));
});

// ---- the page itself ----

const CSS = readFileSync("data/report/report.css", "utf8");
const SCRIPT = readFileSync("data/report/report.js", "utf8");

describe("the HTML page", () => {
  test("carries a policy of the hashes of its one style and one script", () => {
    const text = html(primaryReport());
    const page = readHtml(text);
    const [style, ...otherStyles] = page.raw.style;
    const [script, ...otherScripts] = page.raw.script;
    expect([otherStyles, otherScripts]).toEqual([[], []]);
    expect([style, script]).toEqual([CSS, SCRIPT]);
    const hash = (content = ""): string =>
      `'sha256-${createHash("sha256").update(content).digest("base64")}'`;
    const policy = page.elements.find((e) => e.attributes["http-equiv"] !== undefined);
    expect(policy?.attributes["content"]).toBe(
      `default-src 'none'; style-src ${hash(style)}; script-src ${hash(script)}; base-uri 'none'; form-action 'none'`,
    );
    expect(text.indexOf("Content-Security-Policy")).toBeLessThan(text.indexOf("<style>"));
    expect(page.elements.filter((e) => e.tag === "h1")).toHaveLength(1);
  });

  test("loads nothing and has no inline style or handler", () => {
    for (const content of [CSS, SCRIPT]) {
      expect(content).not.toMatch(/<\/|url\(|@import|https?:/i);
    }
    const page = readHtml(html(full()));
    for (const { tag, attributes } of page.elements) {
      for (const [name, value] of Object.entries(attributes)) {
        expect(name).not.toMatch(/^(style|on)/);
        if (value.includes("://")) expect([tag, name]).toEqual(["a", "href"]);
        if (tag === "a" && value.includes("://")) {
          expect(attributes["rel"]).toBe("noreferrer noopener");
        }
      }
    }
  });

  test("names every label, caption and target that an attribute points at", () => {
    const page = readHtml(html(full()));
    const ids = page.elements.flatMap((e) => e.attributes["id"] ?? []);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { attributes } of page.elements) {
      const wanted = [attributes["for"], attributes["aria-labelledby"]];
      if (attributes["href"]?.startsWith("#")) wanted.push(attributes["href"].slice(1));
      for (const id of wanted) if (id !== undefined) expect(ids).toContain(id);
    }
  });

  test("has the contrast both themes and print need", () => {
    const themes = [...CSS.matchAll(/:root \{([^}]*)\}/g)].map(
      (block) =>
        new Map(
          [...(block[1] ?? "").matchAll(/--([a-z]+): (#[0-9a-f]{6});/g)].map(
            (match) => [match[1] ?? "", match[2] ?? ""] as const,
          ),
        ),
    );
    expect(themes).toHaveLength(3);
    const luminance = (colour: string): number => {
      const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
        const part = parseInt(colour.slice(at, at + 2), 16) / 255;
        return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const theme of themes) {
      const ratio = (one: string, two: string): number => {
        const [high = 0, low = 0] = [one, two]
          .map((name) => luminance(theme.get(name) ?? "not a colour"))
          .sort((a, b) => b - a);
        return (high + 0.05) / (low + 0.05);
      };
      for (const background of ["background", "surface"]) {
        for (const text of ["text", "muted", "link"]) {
          expect(ratio(text, background), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
        }
        for (const line of ["border", "focus"]) {
          expect(ratio(line, background), `${line} on ${background}`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });
});
