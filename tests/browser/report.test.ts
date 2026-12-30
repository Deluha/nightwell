// The HTML report in a real Chrome: its policy, its requests, hostile text and accessibility.
// Runs only with NIGHTWELL_BROWSER set: "chrome", or the absolute path of a Chromium executable.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import axe from "axe-core";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { loadCodeReport } from "../../scripts/lib/variants.ts";
import { loadRulePack, render, type AuditReport } from "../../src/index.ts";
import { readHtml } from "../report/html.ts";
import { primaryReport } from "../report/primary.ts";
import { full, incomplete, nothingScanned, pinned, poisoned } from "../report/reports.ts";

const BROWSER = process.env["NIGHTWELL_BROWSER"];
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const ROWS = "tr[data-area]";
const RECORD_VIOLATIONS = `
  window.violations = [];
  document.addEventListener("securitypolicyviolation", (event) => {
    window.violations.push(event.violatedDirective + " " + event.blockedURI);
  });
`;

function launch(value: string): Promise<Browser> {
  if (value === "chrome") return chromium.launch({ channel: "chrome" });
  if (isAbsolute(value)) return chromium.launch({ executablePath: value });
  throw new Error(`NIGHTWELL_BROWSER must be "chrome" or an absolute path, not "${value}"`);
}

interface Opened {
  page: Page;
  url: string;
  scripts: boolean;
  requests: string[];
  errors: string[];
  dialogs: string[];
}

describe.skipIf(BROWSER === undefined)("the HTML report in a browser", () => {
  let browser: Browser;
  let directory: string;
  let joined: AuditReport;

  beforeAll(async () => {
    browser = await launch(BROWSER ?? "");
    directory = mkdtempSync(join(tmpdir(), "nightwell-browser-"));
    joined = pinned({ ...(await loadCodeReport(loadRulePack())).report, label: "local" });
  }, 60_000);

  afterAll(async () => {
    // Either is unset when beforeAll failed early.
    await (browser as Browser | undefined)?.close();
    if ((directory as string | undefined) !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  async function open(name: string, text: string, scripts: boolean): Promise<Opened> {
    const file = join(directory, `${name}.html`);
    writeFileSync(file, text);
    const context = await browser.newContext();
    await context.addInitScript(RECORD_VIOLATIONS);
    const page = await context.newPage();
    const opened: Opened = {
      page,
      url: pathToFileURL(file).href,
      scripts,
      requests: [],
      errors: [],
      dialogs: [],
    };
    context.on("request", (request) => opened.requests.push(request.url()));
    page.on("console", (message) => {
      if (message.type() === "error") opened.errors.push(message.text());
    });
    page.on("pageerror", (error) => opened.errors.push(error.message));
    page.on("dialog", (dialog) => {
      opened.dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    // Scripts are off only while the page loads, so its own never runs; axe needs them afterwards.
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setScriptExecutionDisabled", { value: !scripts });
    await page.goto(opened.url, { waitUntil: "load" });
    await session.send("Emulation.setScriptExecutionDisabled", { value: false });
    return opened;
  }

  /** Nothing was refused, failed, fetched or asked, and the page holds only what it shipped. */
  async function expectQuiet(opened: Opened, text: string): Promise<void> {
    const { page, url, scripts, requests, errors, dialogs } = opened;
    await page.waitForTimeout(100);
    // The listener hears nothing with scripts off at load; the console errors carry that check.
    if (scripts) expect(await page.evaluate("window.violations")).toEqual([]);
    expect(errors).toEqual([]);
    expect(requests).toEqual([url]);
    expect(dialogs).toEqual([]);
    expect(
      await page.evaluate("[...document.querySelectorAll('*')].map((e) => e.localName)"),
    ).toEqual(readHtml(text).elements.map(({ tag }) => tag));
  }

  async function expectAccessible(page: Page, state: string): Promise<void> {
    await page.evaluate(axe.source);
    const {
      violations,
      passes,
      incomplete: unsure,
    } = await page.evaluate<axe.AxeResults>(
      `axe.run(document, { runOnly: { type: "tag", values: ${JSON.stringify(TAGS)} } })`,
    );
    expect(passes.length, state).toBeGreaterThan(0);
    const found = violations.map(({ id, nodes }) => ({ id, at: nodes[0]?.target }));
    expect(found, state).toEqual([]);
    for (const { id } of unsure) undecided.add(id);
  }

  async function expectAccessibleInBothThemes(page: Page, state: string): Promise<void> {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expectAccessible(page, `${state}, ${colorScheme}`);
    }
  }

  const undecided = new Set<string>();
  afterAll(() => {
    if (undecided.size > 0) {
      process.stdout.write(`axe could not decide: ${[...undecided].sort().join(", ")}\n`);
    }
  });

  async function visibleRows(page: Page): Promise<number> {
    return page.locator(ROWS).filter({ visible: true }).count();
  }

  /** Chooses the first value that hides a row. */
  async function filterSomething(page: Page): Promise<void> {
    const rows = page.locator(ROWS);
    const total = await rows.count();
    for (const name of ["area", "severity", "confidence", "tie-kind"]) {
      for (const option of await page.locator(`#filter-${name} option`).all()) {
        const value = (await option.getAttribute("value")) ?? "";
        const matching = await page.locator(`tr[data-${name}="${value}"]`).count();
        if (value === "" || matching === total) continue;
        await page.locator(`#filter-${name}`).selectOption(value);
        expect(await visibleRows(page)).toBe(matching);
        return;
      }
    }
    throw new Error("no filter value hides a row");
  }

  const reports: [string, () => AuditReport][] = [
    ["primary", () => pinned(primaryReport())],
    ["incomplete", incomplete],
    ["nothing-scanned", nothingScanned],
    ["hostile", () => poisoned(full(joined), () => true)],
  ];

  test(
    "without scripts, a refused style is heard on the console",
    { timeout: 60_000 },
    async () => {
      const text = render(nothingScanned(), "html").replace(
        "</head>",
        "<style>p {}</style></head>",
      );
      const { page, errors } = await open("unhashed-style", text, false);
      try {
        await expect.poll(() => errors.join("\n")).toMatch(/inline style violates/);
      } finally {
        await page.context().close();
      }
    },
  );

  describe.each(reports)("%s", (name, report) => {
    test(
      "with scripts: quiet, filtered, printed and accessible",
      { timeout: 180_000 },
      async () => {
        const text = render(report(), "html");
        const opened = await open(name, text, true);
        const { page } = opened;
        try {
          await expectQuiet(opened, text);
          const total = await page.locator(ROWS).count();
          expect(total === 0).toBe(name === "nothing-scanned");
          await expectAccessibleInBothThemes(page, "screen");

          if (total > 0) {
            expect(await page.locator(".filters").isVisible()).toBe(true);
            await filterSomething(page);
            expect(await visibleRows(page)).toBeLessThan(total);
            await expectAccessibleInBothThemes(page, "filtered");
            await page.emulateMedia({ media: "print" });
            expect(await visibleRows(page)).toBe(total);
            await expectAccessibleInBothThemes(page, "print");
            await page.emulateMedia({ media: "screen" });
            await page.getByRole("button", { name: "Reset filters" }).click();
            expect(await visibleRows(page)).toBe(total);
          } else {
            expect(await page.locator(".filters").count()).toBe(0);
            await page.emulateMedia({ media: "print" });
            await expectAccessibleInBothThemes(page, "print");
          }
          await expectQuiet(opened, text);

          // The policy is on: a script the page did not ship is refused and reported.
          await page.evaluate(`{
          const script = document.createElement("script");
          script.textContent = "window.ran = true";
          document.body.append(script);
        }`);
          await page.waitForFunction("window.violations.length > 0");
          expect(await page.evaluate("window.ran === true")).toBe(false);
        } finally {
          await page.context().close();
        }
      },
    );

    test("without scripts: quiet, complete and accessible", { timeout: 120_000 }, async () => {
      const text = render(report(), "html");
      const opened = await open(`${name}-no-script`, text, false);
      const { page } = opened;
      try {
        await expectQuiet(opened, text);
        expect(await visibleRows(page)).toBe(await page.locator(ROWS).count());
        expect(await page.locator(".filters").filter({ visible: true }).count()).toBe(0);
        await expectAccessibleInBothThemes(page, "no script");
        await page.emulateMedia({ media: "print" });
        await expectAccessibleInBothThemes(page, "no script, print");
        expect(await visibleRows(page)).toBe(await page.locator(ROWS).count());
      } finally {
        await page.context().close();
      }
    });

    test("does not scroll sideways at 320 CSS pixels", { timeout: 60_000 }, async () => {
      const opened = await open(`${name}-narrow`, render(report(), "html"), true);
      const { page } = opened;
      try {
        await page.setViewportSize({ width: 320, height: 640 });
        expect(await page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(
          320,
        );
      } finally {
        await page.context().close();
      }
    });
  });
});
