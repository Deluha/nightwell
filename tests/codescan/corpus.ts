// A generated project for the performance budget: one module makes a client, and each other file
// queries through it and imports an earlier one. Written below a directory the test removes.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const EXTENSIONS = ["ts", "tsx", "js", "jsx", "ts", "vue", "svelte", "ts"];
const LINES = 200;

const step = (k: number): string => `export function step${k}(input, options = {}) {
  const items = input.filter((one) => one.kind === "k${k}").map((one) => ({ ...one, at: ${k} }));
  if (items.length > ${k}) {
    return { items, total: items.reduce((sum, one) => sum + one.at, 0), label: \`step \${options.name}\` };
  }
  return null;
}
`;

/** Writes `files` source files of about 200 lines below `root`, and the client they use. */
export function writeCorpus(root: string, files: number): void {
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const directory = (i: number): string => `src/area${i % 50}/part${i % 7}`;
  const dependencies = { "@supabase/supabase-js": "2.0.0" };
  write("package.json", JSON.stringify({ name: "corpus", dependencies }));
  write(
    "src/client.ts",
    'import { createClient } from "@supabase/supabase-js";\n' +
      "export const db = createClient(process.env.PROJECT_URL!, process.env.PROJECT_KEY!);\n",
  );
  for (let i = 0; i < files; i++) {
    const extension = EXTENSIONS[i % EXTENSIONS.length] ?? "ts";
    let text = 'import { db } from "../../client";\n';
    const earlier = i - 8;
    if (earlier > 0) {
      const from = `../../area${earlier % 50}/part${earlier % 7}/file${earlier}`;
      text += `import { load${earlier} } from "${from}";\n`;
    }
    text += `export async function load${i}(id) {
  const { data } = await db.from("table${i % 40}").select("*").eq("id", id);
  return ${earlier > 0 ? `[data, load${earlier}]` : "data"};
}
`;
    for (let k = 0; text.split("\n").length < LINES; k++) text += step(k);
    if (extension === "vue" || extension === "svelte") {
      text = `<script>\n${text}</script>\n<div>text</div>\n`;
    }
    write(`${directory(i)}/file${i}.${extension}`, text);
  }
}
