import { readFileSync } from "node:fs";

/** The package version; the same relative path serves the sources and the compiled files. */
export function toolVersion(): string {
  return own().version;
}

export function toolName(): string {
  return own().name;
}

/** The page of the package's repository. */
export function toolHome(): string {
  return own()
    .repository.url.replace(/^git\+/, "")
    .replace(/\.git$/, "");
}

function own(): { name: string; version: string; repository: { url: string } } {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  return manifest as { name: string; version: string; repository: { url: string } };
}
