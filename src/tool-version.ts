import { readFileSync } from "node:fs";

/** The package version; the same relative path serves the sources and the compiled files. */
export function toolVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  return (manifest as { version: string }).version;
}
