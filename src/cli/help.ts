import { DEADLINE_DEFAULT_MS } from "../collect/statements.ts";
import { DEFAULT_DB_SOURCE } from "./db-source.ts";
import { EXIT_GAPS, EXIT_OK, EXIT_RUNTIME, EXIT_USAGE } from "./exit.ts";

export const HELP = `Usage: nightwell <command> [options]

Audits a Supabase project and reports its ties to the Supabase platform.

Commands:
  audit      Scan a database, or read a snapshot, and write the report as JSON
  snapshot   Scan a database and write the redacted catalog snapshot

Options:
  --db <source>            Where the connection string comes from (default ${DEFAULT_DB_SOURCE}):
                           env:NAME, file:PATH (owner-only), or - for standard input
  --snapshot <file>        audit: read a snapshot instead of connecting
  --exposed-schemas <a,b>  audit: the schemas the API exposes
  --label <text>           audit: a label for the report
  --timeout <seconds>      Whole-scan deadline (default ${DEADLINE_DEFAULT_MS / 1000})
  --allow-gaps             Exit ${EXIT_OK} although coverage is incomplete
  --out <file>             Write to a new file, mode 600; an existing file is never overwritten
                           (snapshot requires it)
  -h, --help               Show this help
  -V, --version            Show the version

Exit codes:
  ${EXIT_OK}  Done, whatever the findings
  ${EXIT_USAGE}  Usage or configuration error
  ${EXIT_RUNTIME}  Connection or runtime error
  ${EXIT_GAPS}  Coverage is incomplete, unless --allow-gaps

Examples:
  nightwell audit
      Scan the database in NIGHTWELL_DATABASE_URL and print the report
  nightwell audit --db file:db.url --label "before the move" --out report.json
      Read the connection string from an owner-only file and write the report
  nightwell snapshot --db - --out catalog.json
      Read the connection string from standard input and write the snapshot
  nightwell audit --snapshot catalog.json --exposed-schemas public
      Analyse a snapshot without connecting
`;
