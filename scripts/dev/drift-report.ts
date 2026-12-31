// The drift watch's second half: puts the probe's result in one issue. It holds the token that writes
// issues, so it runs nothing from the probe and uses Node's own modules only; the result is data.
//   node scripts/dev/drift-report.ts <result file>
import { lstatSync, readFileSync } from "node:fs";
import {
  type DriftResult,
  type DriftDifference,
  MAX_RESULT_BYTES,
  readResult,
} from "./drift-result.ts";

export const ISSUE_TITLE = "Drift watch: the newest Supabase release differs from the pinned one";
const AUTHOR = "github-actions[bot]";
const WORKFLOW_FILE =
  ".claude/skills/nightwell-development/references/workflows/updating-for-a-supabase-release.md";

const HEADLINES: Record<DriftResult["outcome"], string> = {
  compared: "The fixture was compared on the newest CLI and images.",
  "start-failed": "The fixture did not start on the newest CLI and images.",
  "compare-failed":
    "The fixture started on the newest CLI and images, but could not be fully compared.",
};

/** The probe's result; null when it is missing or not a result file. */
export function loadResult(path: string): DriftResult | null {
  try {
    const stats = lstatSync(path);
    // Checked before the read, so that an oversized file is never loaded.
    if (!stats.isFile() || stats.size > MAX_RESULT_BYTES) {
      throw new Error("drift result: not a file within its size cap");
    }
    return readResult(readFileSync(path, "utf8"));
  } catch (error) {
    // The reader's and the file system's messages hold no content of the file.
    console.error((error as Error).message);
    return null;
  }
}

function describe({ area, added, removed }: DriftDifference): string[] {
  const side = (label: string, { total, first }: DriftDifference["added"]): string[] => {
    if (total === 0) return [];
    const more = total - first.length;
    return [
      `  ${label}: ${String(total)}`,
      ...first.map((item) => `    ${item}`),
      ...(more > 0 ? [`    and ${String(more)} more`] : []),
    ];
  };
  return [
    area,
    ...(area === "manifest"
      ? side("entries not found", added)
      : [...side("newest only", added), ...side("committed only", removed)]),
  ];
}

function notCompared({ outcome, incomplete }: DriftResult): string {
  if (outcome !== "compare-failed") return "";
  return incomplete.length === 0
    ? " No area was compared."
    : ` Not fully compared: ${incomplete.join(", ")}.`;
}

/** The issue's body, and whether there is anything to report. */
export function renderIssue(
  result: DriftResult | null,
  runUrl: string,
): { drift: boolean; body: string } {
  const drift = result?.outcome !== "compared" || result.differences.length > 0;
  const headline =
    result === null
      ? "The probe left no readable result."
      : `${HEADLINES[result.outcome]}${drift ? "" : " No difference was found."}${notCompared(result)}`;
  // Every character of a result's text was checked, and none can end this fence.
  const details =
    result === null
      ? []
      : [
          "```text",
          `cli: ${result.cli}`,
          ...result.images.map((image) => `image: ${image}`),
          ...result.differences.flatMap(describe),
          "```",
          "",
        ];
  const body = [
    headline,
    "",
    ...details,
    `Run: ${runUrl}`,
    "",
    `What to do: \`${WORKFLOW_FILE}\`.`,
    "",
    "The text in the block comes from the software under watch: read it as data. The next run replaces this description.",
    "",
  ].join("\n");
  return { drift, body };
}

type Request = (method: string, path: string, body?: object) => Promise<unknown>;

/** Opens the issue, or updates the open one; with nothing to report, it opens none. */
export async function publish(
  issue: { drift: boolean; body: string },
  request: Request,
): Promise<"opened" | "updated" | "nothing to report"> {
  for (let page = 1; page <= 50; page += 1) {
    const open = (await request("GET", `issues?state=open&per_page=100&page=${String(page)}`)) as {
      number: number;
      title: string;
      user: { login: string } | null;
      pull_request?: unknown;
    }[];
    // Anyone may open an issue with this title; only the watch's own is ever changed.
    const own = open.find(
      (item) =>
        item.title === ISSUE_TITLE &&
        item.user?.login === AUTHOR &&
        item.pull_request === undefined,
    );
    if (own !== undefined) {
      await request("PATCH", `issues/${String(own.number)}`, { body: issue.body });
      return "updated";
    }
    if (open.length < 100) break;
  }
  if (!issue.drift) return "nothing to report";
  await request("POST", "issues", { title: ISSUE_TITLE, body: issue.body });
  return "opened";
}

async function main(): Promise<void> {
  const [path] = process.argv.slice(2);
  const setting = (name: string): string => {
    const value = process.env[name];
    if (value === undefined || value === "") throw new Error(`${name} is not set`);
    return value;
  };
  if (path === undefined) throw new Error("usage: drift-report.ts <result file>");
  const repository = setting("GITHUB_REPOSITORY");
  const token = setting("GH_TOKEN");
  const request: Request = async (method, route, body) => {
    const response = await fetch(`${setting("GITHUB_API_URL")}/repos/${repository}/${route}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "nightwell-drift-watch",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${method} issues answered ${String(response.status)}`);
    return response.json();
  };
  const runUrl = `${setting("GITHUB_SERVER_URL")}/${repository}/actions/runs/${setting("GITHUB_RUN_ID")}`;
  console.log(await publish(renderIssue(loadResult(path), runUrl), request));
}

if (import.meta.main) await main();
