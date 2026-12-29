#!/usr/bin/env bash
# Builds and packs the package, installs the tarball into an empty directory
# with install scripts off, and runs the binary, the library entry point and the parser.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"

npm run --silent build
tarball="$root/$(npm pack --silent --ignore-scripts | tail -n 1)"
work="$(mktemp -d)"
trap 'cd "$root" && rm -rf "$work" "$tarball"' EXIT

cd "$work"
npm init --yes > /dev/null
npm install --ignore-scripts --no-audit --no-fund "$tarball" > /dev/null

expected="$(node -p "require('$root/package.json').version" 2>/dev/null || node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1])).version)" "$root/package.json")"
actual="$(npx --no-install nightwell --version)"
if [ "$actual" != "$expected" ]; then
  echo "package-smoke: binary printed '$actual', expected '$expected'" >&2
  exit 1
fi
npx --no-install nightwell --help > /dev/null
npx --no-install nightwell plan --snapshot "$root/tests/snapshots/fixture-pg17.json" > /dev/null
# The HTML report's style and script are read from data/report/ in the package.
npx --no-install nightwell audit --snapshot "$root/tests/snapshots/fixture-pg17.json" --format html > /dev/null
# The rule pack and the score's data are read from files that have to be in the package.
node --input-type=module -e '
const { analyze, loadRulePack } = await import("nightwell");
analyze(null, loadRulePack());'
# The parser starts a worker from a file of its own, which has to be in the package.
node --input-type=module -e '
const { createParser } = await import("./node_modules/nightwell/dist/codescan/parse.js");
const parser = createParser();
if (!(await parser.parse({ text: "export const a = 1;", language: "ts" })).ok) process.exit(1);
await parser.close();'
echo "package-smoke: ok ($actual)"
