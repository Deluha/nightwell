// Writes schema/*.schema.json from the model, tagged for the release the package version names.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { format, resolveConfig } from "prettier";
import { buildSchemas, schemaTag } from "../../src/model/index.ts";

const pkg: unknown = JSON.parse(readFileSync("package.json", "utf8"));
const version =
  typeof pkg === "object" && pkg !== null && "version" in pkg ? String(pkg.version) : "";

mkdirSync("schema", { recursive: true });
for (const [name, schema] of Object.entries(buildSchemas(schemaTag(version)))) {
  const path = `schema/${name}.schema.json`;
  const options = await resolveConfig(path);
  // Prettier decides the layout, so the committed files pass the format check.
  const text = await format(JSON.stringify(schema), { ...options, filepath: path });
  writeFileSync(path, text);
}
