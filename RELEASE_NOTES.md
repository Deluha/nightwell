# Release notes

What shipped. The planned scope is in [ROADMAP.md](ROADMAP.md).

## v0.1.0 — in development

Nothing is released yet. Entries are added phase by phase and become the release entry at v0.1.0.

### Foundations (Phase 0)

- The package shape: an ES-module package for Node.js 22, 24 and 26 with a typed entry point and the
  `nightwell` binary, which checks the Node.js version first and prints its version and help.
- The project's public documents: contributing guide, code of conduct, security policy, threat model,
  stability policy and maintainers.
- The development gates: `npm run verify`, git hooks, and CI with a single required check, a secret
  scan, static analysis, dependency review and a supply-chain scorecard.

### Demo fixture (Phase 1)

- A demo project, "Cellarbook", for tests and demonstrations: schema, access control, storage and
  realtime, platform features, controls and hostile content in PostgreSQL; edge functions; application
  code in several forms. All data is synthetic. It is scanned, never deployed. See `fixture/README.md`.
- A manifest of every planted feature (feature area, tie or control, location, public source), held to
  the fixture by an offline and a live test.
- An oracle that loads the fixture's non-managed schemas into stock PostgreSQL 17, bare and with stand-in
  roles, and checks that each tie fails on the platform names it declares or differs as declared and each
  control loads; cascades are listed apart and never counted as proof.
- CI boots the fixture on PostgreSQL 17 and 15 and runs the live tests and the oracle; a manually
  started workflow uploads schema dumps and platform-object query results as artefacts.

### Database collector (Phase 2)

- The collector reads a Supabase database through a fixed, read-only statement set (one transaction,
  savepoints around each page, rolled back at the end) and writes a redacted, canonical catalog snapshot:
  no literal, long number or comment is stored, partitions are rolled up to their parent, and a coverage
  entry records every query that did not complete. It uses the `pg` driver, now bundled with its
  dependencies.
- The connection string is parsed by Nightwell; only `sslmode` and `application_name` are accepted, no
  `PG*` variable and no password file is read, and a host that is not this machine needs verified TLS.
- Review fixes to the collector: only a string after `execute` (or a `format` call that follows it) is
  read as dynamic SQL; a keyset read ends only at a page with no rows; an operator is scanned to 63
  characters, which keeps lexing linear; a connection error never names a parameter; the driver's
  JavaScript client is used whatever `NODE_PG_FORCE_NATIVE` says; relations are keyed by schema and name
  together; the roll-up of partitions does not depend on row order; a statement failure that no coverage
  entry records ends the scan with a fixed message; the placeholder length buckets are defined once and
  the snapshot schema allows no other value.

### Public API and command line (Phase 2)

- The public API: `collectSnapshot`, `analyze`, `loadRulePack`, `render` (JSON), `parseSnapshot` and
  `parseReport`, with the model types, the enumerations and the typed errors. A committed report,
  `docs/api-report.d.ts`, pins it, and the offline suite fails when it drifts.
- The commands `nightwell audit`, `nightwell audit --snapshot <file>` and `nightwell snapshot --out <file>`.
  The connection comes from `--db env:NAME`, `file:PATH` (owner-only) or `-`; output files are created with
  mode 600 and never overwritten. Exit codes: 0, 2 usage or configuration, 3 connection or runtime, 4
  incomplete coverage (`--allow-gaps` accepts it on `audit`).
- The pack manifest names the default exposed schemas and the setting that holds the list; the collector
  keeps that setting's value when it is a plain schema list.

### Renderers and the command-line contract (Phase 2)

- `render(report, "terminal", options)` prints a terminal summary: inputs, ties counted by area in two
  separate blocks (by severity and by tie kind, never added together), findings grouped by area and
  rule, coverage gaps, what was not assessed, the pack version, and the statement that a tie is a
  dependency, not a defect. `RenderOptions` (`color`, `width`, `verbose`) is exported.
- New flags `--format terminal|json`, `--force`, `--quiet`, `--verbose`, `--color` and `--no-color`, and
  the command `nightwell render <report.json>`, which renders a saved report without scanning and exits
  4 on incomplete coverage unless `--allow-gaps`. `--out` still never overwrites a file; `--force`
  replaces a regular file atomically and never through a link. Colour follows the terminal, `NO_COLOR`,
  `TERM=dumb`, `FORCE_COLOR` and the flags, and never goes into a file. Each command has its own help.
- Every value printed to a terminal is encoded by one function: controls, bidirectional and zero-width
  characters become visible escapes (`\x1b`, `\u202e`) and a backslash is doubled. Messages that quote a
  path now show these escapes as `\xNN` for characters below U+0100.
