# Release notes

What shipped. The planned scope is in [ROADMAP.md](ROADMAP.md).

## v0.1.0 — in development

Nothing is released yet. Entries are added phase by phase and become the release entry at v0.1.0.

### Foundations (Phase 0)

- The package shape: an ES-module package for Node.js 22 (22.18 or later), 24 (24.11 or later) and 26 with a typed entry point and the
  `nightwell` binary, which checks the Node.js version first and prints its version and help.
- The project's public documents: contributing guide, code of conduct, security policy, threat model,
  stability policy and maintainers.
- The development gates: `npm run verify`, git hooks, and CI with required checks, a secret
  scan, static analysis, dependency review and a supply-chain scorecard.
- Contributor guidance for assistant sessions: the working contract lists the commands and what a
  compaction keeps; session hooks check an edited file and, once before a session stops, run the fast
  checkers, with capped output; the development tools are installed when a cloud session starts or
  resumes, and not after a compaction; credential files are denied to a session.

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

### Database scan (Phase 2)

- `nightwell audit` scans a Supabase database and reports its ties to the platform: dependencies on
  platform functions, roles, schemas, extensions, the realtime publication, outbound requests and REST
  exposure, each with a severity, a tie kind, a confidence, the rule's public source and a statement of
  fact. The built-in rule pack is data, versioned with a changelog; a tie is a dependency, not a defect.
- The scan sends a fixed, read-only statement set (one repeatable-read transaction, a savepoint around each
  page, rolled back at the end) and the catalog queries shipped with the package, under one deadline. It
  stores a redacted, canonical snapshot: no literal, long number or comment, partitions rolled up to their
  parent, and a coverage entry for every query that did not complete. Tests prove against a live server
  that a scan leaves the database unchanged, that the server's own statement log holds nothing else, that
  it calls no shadowing or canary function, and that no canary credential and no part of the connection
  string reaches any output, error or stack trace.
- The connection comes from `--db env:NAME`, `file:PATH` (owner-only) or `-`; a string on the command line
  is accepted with a warning. A connection string typed into any other argument (a path, a label, an
  unknown flag) is never echoed: a path shows as `<a connection string>`, and `--label` refuses one. Only `sslmode` and `application_name` are read from it, no
  `PG*` variable and no password file, and a host that is not this machine needs verified TLS.
- Commands: `nightwell audit`, `audit --snapshot <file>` (the same findings as a live audit of the same
  database), `snapshot --out <file>` and `render <report.json>`, which prints a saved report in any form
  without scanning. Flags: `--format terminal|json`, `--out`, `--force`, `--label`, `--timeout`,
  `--quiet`, `--verbose`, `--color`, `--no-color`, `--allow-gaps` and `--exposed-schemas`. Output files are
  created with mode 600 and never overwritten without `--force`, which replaces a regular file and never
  through a link. Results go to standard output, everything else to standard error. Exit codes: 0, 2 usage
  or configuration, 3 connection or runtime, 4 incomplete coverage (`--allow-gaps` accepts it).
- The terminal summary shows the inputs, ties by area in two separate blocks (by severity and by tie kind,
  never added together), findings grouped by area and rule with their first subjects, coverage gaps, what
  was not assessed and the pack version. A subject of a column, constraint, policy, trigger or similar
  prints with its table (`public.shelves.id`), a function with its arguments, and a grant as
  `table public.shelves to anon (SELECT)`; an extension prints as its name and default privileges as
  `default privileges of <grantor> in <schema> on <type> to <grantee> (<privilege>)`. Colour follows the terminal, `NO_COLOR`, `TERM=dumb`,
  `FORCE_COLOR` and the flags, and never goes into a file.
- Connections that work on hosted projects and fail clearly: no named statements (so a transaction-mode
  pooler serves the scan), `--ssl-ca <file>` and a warned, recorded `--tls-no-verify` (refused for platform
  hosts), a refused placeholder password, distinct connection failure classes with platform hints held in
  the rule pack (including the pooler user-name hint for an `other` failure and the IPv6 hint for an
  unresolved direct host), host names compared in lower case without a final dot, `--ssl-ca` refusing a
  file with no PEM certificate, and `tls` in the snapshot header and the report. The TLS-off warning is
  not printed when the scan is refused before connecting. `TlsOptions` is exported. A certificate authority or
  `--tls-no-verify` with a connection that does not use TLS is refused. `--ssl-ca` replaces the default
  trusted roots for the connection. Snapshots and reports taken before this release lack `tls` and must be
  retaken.
- The scanner role: `sql/scanner-role.sql` creates `nightwell_scanner` (login, no inheritance, no
  superuser, no row-security bypass, two connections, an expiry the owner chooses, read-only by default,
  statement 15 s, lock 1 s, idle in transaction 30 s) with column-level grants on cron (without
  username), Vault (name only) and buckets (id, name, public only) where those schemas exist, usage on
  the queue schema and a column grant on `pgmq.meta (queue_name, is_partitioned, is_unlogged)`, and
  prints a notice per grant.
  The snapshot header and the report carry `connecting_role` (`superuser`, `bypass_rls`,
  `owns_user_tables`, `can_write`; no role name), the terminal summary and one standard-error line that
  `--quiet` keeps warn when any is true, and `RolePosture` is exported. Snapshots and reports taken before
  this entry lack `connecting_role` and must be retaken.
- The scan uses the `pg` driver, bundled with its dependencies. The pack manifest names the default exposed
  schemas and the setting that holds the list; the collector keeps that setting's value when it is a plain
  schema list.
- Every value printed to a terminal is encoded by one function: every control and format character
  (escape, bidirectional, zero-width, tag), line and paragraph separator and lone surrogate becomes a
  visible escape (`\x1b`, `\u202e`, `\u{e0041}`) and a backslash is doubled; the JSON report holds none
  of them raw. What a CI runner would read as a workflow command is escaped too: `[` after `##`, and a
  `::` that stands first or after white space.
- A tie that is carried by a call (a call to a platform function, an outbound request, a reference to a
  platform object) also reaches every caller of the function, and the message says so: `<caller> reaches
<value> through <path>`. REST exposure, role, setting, extension, publication and platform-table
  findings state a fact about their own object and are never passed on to callers. A relation or function
  counts as exposed only when the role also holds `USAGE` on its schema, and a grant to an object's own
  owner is not reported.
- The public API: `collectSnapshot`, `analyze`, `loadRulePack`, `render`, `parseSnapshot` and
  `parseReport`, with the model types, the enumerations and the typed errors. A committed report,
  `docs/api-report.d.ts`, pins it. The JSON schemas for the report, the snapshot and the rule files ship
  in `schema/`; a committed report and snapshot are validated against them.

### Database scan hardening (Phase 3)

- The scanner role's SQL is described under the Phase 2 entry above.
- Collector limits: a query stops at 200,000 rows across its pages and its coverage entry is
  `limit-exceeded` only when a row past the cap exists, the rows up to the cap being kept; a single-page
  query (storage buckets, cron jobs, queues, Vault secret names, security labels) is bounded on the wire
  at one row past the cap, so the server sends no more; a snapshot larger than the 64 MiB document limit
  is cut to fit, entries leaving the end of its largest lists (a routine keeps its place and loses its
  body, from the end, so no grant is read against a missing owner), and each query that lost rows is
  `limit-exceeded` with the count left out
  (only a snapshot that cannot be cut to fit ends the scan with a runtime error, exit code 3); a lock timeout on a relation's check or read is a `lock-timeout` gap for that relation,
  and on the server, posture or preamble statements it ends the scan with an error that names the lock.
- Wire bound: every free-text column a query reads (definitions, expressions, bodies, settings, names,
  schedules, versions) is measured on the server against the 1 MiB field cap and sent as NULL with an
  `over_cap` flag when over it; the query's coverage entry is then `limit-exceeded`. A role's settings
  are bounded one setting at a time, so one large setting does not hide the others, the exposed-schema
  list included. A role's settings are also bounded in total per settings row (at most two per role): the
  kept ones (smallest first) stay within one cap together and the rest are dropped with `over_cap` set.
- The scan holds less memory on a very large catalog: the snapshot is sized and written without a copy of
  the whole document or of the rows it was built from, and the output is byte for byte what it was.
- A grant on a relation or routine that is missing from a `relations` or `routines` read that is not
  complete is dropped, as its owner is unknown. An `extensions` read that is not complete gives inventory
  state `none`.
- Live budget proofs (`tests/proofs/budgets.live.test.ts`): a held exclusive lock, a concurrent schema
  change, a killed client, a generated catalog of 5,000 tables and 10,000 policies and a hostile catalog
  (a 100 MB function body, a million comments, a 10,000-node call cycle) stay within the deadline and
  the memory budget. The README gains a "Cost on the scanned database" section.
- A catalog pre-check (`relation-check`) runs before the configuration queries; a relation that is absent
  or not readable by the scanning role is a named gap in `coverage`, not a failed scan.
- Configuration relations are collected by name, never by value, except that a scheduled job's command is
  kept as its token stream with literals redacted: scheduled jobs, Vault secrets (name only), message
  queues, storage buckets, foreign servers (with the
  extension that owns the wrapper's handler), user mappings (server and role) and security labels (provider
  and place). They are new snapshot sections and engine subjects.
- Twelve rules over them, each held to the fixture: `db.cron.job`, `db.cron.outbound-request`,
  `db.vault.secret`, `db.vault.decrypted-read`, `db.queue.queue`, `db.queue.call`,
  `db.fdw.wrappers-server`, `db.fdw.server` (portable), `db.fdw.user-mapping-api-role`,
  `db.auth.hook-function`, `db.storage.bucket` and `db.seclabel.pgsodium`. A grant of `EXECUTE` to the
  Auth hook role is now reported by `db.auth.hook-function` and no longer by
  `db.roles.grant-to-platform-role`. Grants carry a `privilege` fact.
- A rule may carry an optional `confidence`, the most a finding of that rule may have: the finding keeps
  the lower of the match's confidence and the rule's. Additive within rule-file schema version 1.
- The query checker (`check-queries`) is stricter: a one-part column reference is accepted only as an
  output name in the top-level `ORDER BY`; whole-row references and join aliases are rejected; and a
  column read through a subquery or function alias must be one of its outputs, a function's outputs
  coming only from its column alias or column definition list.
- The snapshot gains `platform_migrations` (the newest auth and storage migration, from two new queries
  `auth-migration` and `storage-migration`) and a header flag `platform_host` (whether the connection host
  matched the pack's platform host shapes; no host is stored), within `schema_version` 1. The scanner
  role is granted nothing on `auth.schema_migrations` or `storage.migrations`, so a scan as that role
  names a gap for each and compares the rest; an owner-role scan reads them. The pack manifest gains
  `platform.signature` and `platform.tooling_schemas` (managed schemas a tool creates, such as
  `supabase_migrations`, whose objects stay the platform's even when the inventory lacks them), and
  the pack gains the platform inventory, `packs/inventory/<image tag>.json`, with its own format
  version and schema, generated by `npm run inventory:fixture`, and read only from the built-in
  pack, never from a pack directory a caller supplies. The report gains
  `platform` (`deployment`, `basis`, `inventory`), and the exported API gains `DEPLOYMENTS`,
  `INVENTORY_STATES`, `DEPLOYMENT_BASES`, the types `Deployment`, `DeploymentBasis`,
  `InventoryState`, `PlatformReport`, `PlatformInventory` and `PlatformFingerprint`, and
  `RulePack.inventories`. The engine reads the inventory: an object in a managed schema that the
  inventory does not list, and a database-level grant it does not list, is an ordinary subject, so a
  function a project added to `extensions` is reported; when the inventory differs from the scan, the
  findings that rest on that absence are capped at probable, and the terminal summary says so.
- Variant snapshots: the PostgreSQL 15 fixture's snapshot is committed with its provenance
  (`npm run snapshot:fixture -- --pg 15`), and its image has its own platform inventory,
  `packs/inventory/supabase-postgres-15.20.0.004.json` (`npm run inventory:fixture -- --pg 15`),
  listed in `verified_against.images`. No hosted-project snapshot was taken in this phase: the pack
  manifest gains the required field `platform.hosted_reference`, `none` here (no rule has been
  checked against a hosted project; rules are proven on local boots only), or the date of such a
  snapshot. The report's `platform` gains `hosted_reference`, the terminal summary states it once,
  and the exported API's `PackManifest.platform` and `PlatformReport` gain it.
- Configuration file: `nightwell.config.json` (`schema_version` 1, published as
  `schema/config.schema.json`), read by `audit`, found upward from the working directory to the first
  directory holding `.git` and never above it, or named by the new `--config <file>`. Keys: `label`,
  `exposed_schemas`, `format` (a flag wins), `rules_off` and `suppressions` (a finding id, or a rule and an
  object), each with a required reason and an optional `expires` day. A suppressed finding stays in the
  JSON report with a `suppression`; the terminal summary counts it instead of listing it; an expired one
  returns with a warning; a suppression that matches nothing warns; the exit code never changes. An unknown
  key, or a rule the pack lacks, is a configuration error (exit 2). The report gains a required `config`
  (`null`, or the file's relative path, digest and the rules switched off) and a finding an optional
  `suppression`, within `schema_version` 1. The exported API gains `parseConfig`, the configuration types,
  `AuditReport.config`, `Finding.suppression` and the `config` option of `analyze`.
- Rule packs: the report's `pack` gains `digest` and `external`, a rule summary gains `pack` and an
  optional `wording`, and `--rules <dir>` loads an external pack of detection rules (its manifest is
  `schema/external-pack-manifest.schema.json`). The new commands `rules list`, `rules explain <id>` and
  `reads` list the rules and what a scan may read. A rule may carry `self_hosted`, its tie kind and wording
  on a self-hosted or local deployment; `db.vault.secret` now reads as a Postgres extension tie there. The
  report's `exposed_schemas.source` gains `config`. The exported API changes as `docs/stability.md` lists.
  A label or reason that contains a connection string anywhere is refused, from the file or `--label`.
- The generated platform inventories and catalog snapshots are marked generated in `.gitattributes`, so
  diffs collapse them. Finding ids are not guaranteed unique: two subjects whose qualified names differ
  only in where a dot falls share an id.
- `nightwell snapshot --pseudonymize` replaces every name a person chose by a keyed pseudonym (the key is
  random per run and never stored), so a snapshot can be shared outside a team; names a built-in rule or
  the platform data uses stay, so analysis yields the same rules and counts. The snapshot format is
  unchanged. `check-rules` now holds the PostgreSQL 15 variant snapshot to its manifest entries and each
  `self_hosted` override to the source and wording checks; no fixture entry is pending. A weekly,
  non-blocking mutation-testing job (Stryker, a development dependency) runs on the engine.
- `--config` no longer echoes a connection string typed in its place; it is refused and shown as
  `<a connection string>`, as in the other file arguments.
- The two platform-migration queries now measure the version and the name with `octet_length`
  against the field cap on the wire, like every other free-text column; an over-cap value is dropped
  and the query reads `limit-exceeded`.
- The inventory script's seed pattern is fixed (a CodeQL finding), and the pooler-error source in
  the pack manifest is pinned to a commit.
- A connection string anywhere in a file argument is no longer echoed in a message, not only at the
  start of it. The pseudonymize docs now name the keywords that are never renamed (`into`,
  `references` and `table`).
- A connection string glued to a word before it (an `x_` prefix, say) is now hidden in a message
  too.
- `check-rules` reports a manifest entry whose `postgres_major` is not an integer; it was checked
  against the primary snapshot before.
- `check-rules` holds every URL in the pack manifest, comments included, to the accepted sources;
  the splinter source there is pinned to a commit.
- `check-queries` requires `params: field-cap` on every query with a `requires` header; every such
  query already declares it.
- A query stops at 256 MiB of the rows it keeps, as read and measured as canonical JSON, and is
  recorded `limit-exceeded` with the detail `byte limit`; this bounds the rows kept, not total
  memory. Before, only the row count and the whole snapshot were bounded.
- The relation check accepts only a plain table without inheritance children or partitions
  (`relkind = 'r'` and `relhassubclass` false); `pg_class.relhassubclass` joins the allow-list.
- The configuration reads use `ONLY`, so an inheritance child or a partition is never scanned
  through its parent.
- The transaction sets `row_security` off, so a read that a policy would filter fails and is
  recorded as `no-privilege` instead of running a policy function as the scanner.
- A routine whose definition is over the size limit and whose source text is empty is stored with no
  body, not with an empty one, so the missing body is not mistaken for a read one.

### Application code scan (Phase 4)

- `nightwell audit` with no database input writes a report instead of failing, and exits 0, or 4 on a coverage gap: no `--db`,
  `--snapshot`, `--ssl-ca`, `--tls-no-verify` or `--exposed-schemas`, and `NIGHTWELL_DATABASE_URL` not set.
  The report's `tls`, `connecting_role`, `platform` and `exposed_schemas` are then `null`, within
  `schema_version` 1, the database input reads `not-provided`, and the terminal summary says the database
  was not scanned and prints the command that adds it. The exported types of the four fields include `null`, and `analyze`
  takes `null` in place of a snapshot.
- `nightwell audit` reads and parses the JavaScript, TypeScript, Vue, Svelte and Astro files of the working
  directory, with or without a database, links them and follows clients through them.
- Followed: relative imports, `paths`, `baseUrl` and `extends` of a project configuration, workspaces, the
  `$lib`, `~`, `@`, `~~` and `@@` aliases of SvelteKit and Nuxt projects, and the import map of a Deno
  configuration. Not followed: clients kept in arrays or made through other packages, method names
  computed from anything but a literal, the later call of a bound method, the `references` of a project
  configuration, generated configuration that is not in the project or is ignored (such as under
  `.nuxt/`), aliases set in a framework's own configuration, the `imports` of a `package.json` and URL
  specifiers other than those below. README lists the known limits.
- A package named by an `https://esm.sh/` or `https://cdn.skypack.dev/` URL, imported directly or through an
  import map, is followed as that package; the hosts are data of the rule pack. A URL with a build or registry
  prefix before the name (such as `v135/`) is not followed.
- In a Nuxt project, a composable of `composables/` or `app/composables/` that is called without an import is
  followed; its calls are `probable`, also where a client is passed through it. A name that two such files
  export, a barrel file included, is not followed, and files under `server/` get no composables.
- The scan records where each package is imported (file, line, column, whether types only).
- Known limit: a channel or bucket handle on which no operation is called is not reported.
- A rule pack may hold `code.` rules (matchers `sdk-factory`, `sdk-call`, `sdk-argument`, `imports-package`),
  whose findings are in the report with file, line, column and symbol. `possible` code findings are listed
  apart and counted in no total.
- Two portable code rules, which are no ties and count in no tie total: imports of PostgreSQL drivers,
  query builders and ORMs, and files that declare and export types named `Database` and `Json`. Within
  `schema_version` 1 the report gains the categories `data-access-path` and `generated-artefact` and the
  subject kind `source-file`, and rule packs the matcher `declares-type`.
- The built-in pack holds `code.` rules for: environment variables of the project and those injected
  into functions, gateway paths, hosts, key prefixes and pooler hosts, client creation, the SSR factories and imports of the
  superseded auth helper packages; table queries, embedded selects and filter strings; RPC calls; auth
  sessions, sign-in, MFA and admin calls; storage file and bucket calls; Realtime database changes,
  broadcast and presence; function invocations; and the two portable rules above. Known limit: a select
  string is not reported as embedding
  when its only embed starts with `*,` beside an empty call such as `count()`, or when the embedded columns
  start only with a non-ASCII letter.
  A select string built by a template with `${}` or joined with `+` is not read; a quoted column name with
  parentheses, such as `"Price (USD)"`, is reported as an embed. A literal argument over 8192 characters is
  not read. Not reported as an embed: an empty embed that names only a foreign key (`b!fk()`), and one with
  a carriage return right after the bracket (`b(\rc)`). A method called on a kept presence state is a second
  presence finding. Behind two or more storage prefixes (`throwOnError`, `setHeader`) of the same kind, the
  bucket's name is not shown. Not covered by any rule: `storage.vectors`, `storage.analytics`, `auth.oauth`
  and `new SupabaseClient(...)`. New with them: the subject kind `code-import`, the
  category `superseded-package` and `sdk-argument`'s `member`.
- A rule pack may also use the matchers `environment-name`, `url-literal`, `request-header`, `literal-prefix` and
  `project-path`. The scan looks at string literals and templates, and at environment names read in code or
  set in `.env` and `.env.*` files that are not ignored. A finding shows the pack's own pattern or the variable's
  name, never a literal's text or a variable's value. Within `schema_version` 1 the report gains the categories
  `environment-variable` and `gateway-request`, the fact source `literal`, and the subject kinds `code-literal`
  and `environment-name`. A literal over 8192 characters is not looked at.
  An environment file is read only in part, and gives a gap, from a value that cannot be told from what
  follows it, such as one that starts with an apostrophe and never closes, a single-quoted value ending in
  a backslash, or an unquoted value ending in a single backslash with a line after it.
- Of the literal arguments and member names of a call, only a target (the first argument of a method the
  pack names as taking a project object's name), a member name and a symbol are shown; none that holds a
  URL, and a member or a symbol only when written as an identifier is.
- No shown text of a project (those, a directive's reason, the configuration file's label, exposed schemas
  and reasons, a unit's name and versions) holds a connection string or looks like a key of the platform. A
  directive with such a reason suppresses nothing, a configuration file with such a value is refused, and a
  name or version is left out. Paths of files and directories are shown as they are.
- Fixed: a class or enum followed by an interface of the same name no longer loses the whole file, and an
  interface before a class keeps the class's type. A fault in reading a file is now reported as
  `parse-failed` with `internal-error`, not as a resource limit.
- Breaking: finding ids are now `nightwell-finding-v2`; every earlier id changes once.
- `nightwell-ignore-next-line <rule ids> -- <reason>` in the code suppresses the next line's findings;
  `--no-inline-suppressions` ignores every directive.
- `--timeout`, 120 s by default, covers database, file scan and matching together.
- A missed part is a coverage gap, with the new statuses `unsupported-language` and `parse-failed`, and
  `audit` then exits 4 unless `--allow-gaps` is given. Flow annotations and decorators after `export` do not
  parse.
- The configuration file takes `ignore`, a list of `.gitignore` lines, relative to the file's directory.
- A manifest of another language that names an SDK package with no declaration read is a coverage gap, also
  when the name is only in a comment or prose. A `package.json` or `pnpm-workspace.yaml` that names one with no
  dependency read, or under another name, raises the same kind of gap; an `npm:` alias in a dependency field is
  read as the dependency. Not seen: an SDK's own repository where its URL does not spell the package's name,
  such as `"sb": "github:supabase/supabase-js"` under another key in `package.json`, or a git URL in
  `pubspec.yaml` or `requirements.txt`; a percent-encoded name in a URL; a computed name, such as a Kotlin
  string built from a variable; another registry's alias; a sub-package; a local copy in a folder whose name
  adds something other than a version, or a path inside a copy; a version with a letter in its first number,
  such as `2rc1`; a manifest under another file name, such as `setup.py`, or spelled in another case; and a
  manifest that is a symbolic link, which only the count of skipped links shows.
- The package bundles the parser `@babel/parser` with `@babel/types`, `@babel/helper-string-parser` and
  `@babel/helper-validator-identifier`.
- The supported Node.js minimums are 22.18 and 24.11.

### Large projects and tests of the code scan (Phase 4)

- The scan holds less memory: 5,000 files of about 200 lines are read in about 22 seconds and 1.3 GB
  (measured 2026-12-24, 4 cores, 15 GB). Larger files, and a project past the entry or member limit, take more.
- A project past 5,000,000 entries (syntax nodes and the other kept facts, such as imports and exports) or
  10,000,000 members of their lists (such as object members and call arguments) keeps first the files that make a
  client, then the files that import them, so that it still has findings; every file left out is counted in a
  coverage gap.
- At most 10,000,000 values are followed in a project, and an import specifier or imported name over 200
  characters is not followed; both are coverage gaps. The imported name meant is one in an `import` or re-export
  statement or an `import()` type; a long name destructured from `require` is not told. The query and fragment of
  an `https` or `http` URL that long are not counted, unless an import map that applies to the file has a key that
  is that URL, with or without a query or fragment.
- The configuration files of a project are kept up to 4 MiB in all; a file past that is a coverage gap.
- A target in the code that holds an email address, such as a channel name built around one, is no longer
  shown: it reads `?`, and the finding id changes with it. Reasons, package names and paths are as before.
- A `tsconfig.json` or `jsconfig.json` that extends a file outside the scanned directory is now a coverage
  gap, so `audit` exits 4 for it unless `--allow-gaps` is given. So is one whose `extends` is an absolute
  path or holds a backslash or a NUL character.

### Lockfile limit (Phase 4)

- A lockfile is read up to 16 MiB and 500,000 entries; every other file stays at 2 MiB. A lockfile between
  2 and 16 MiB no longer leaves the scan incomplete for its size.

### Edge functions and project configuration (Phase 4)

- Five rules: `code.edge.function` (one finding for each function directory), `config.auth.hook`,
  `config.rest.exposed-schemas`, `config.functions.settings` and `config.storage.bucket`.
- `audit` reads `supabase/config.jsonc`, `config.json` or `config.toml` at any depth; a JSON form takes
  precedence over TOML. No value of a file is shown, except the names of the Data API schema list, shown as the
  exposed schemas when every one of them may be shown. A file that cannot be read, is not valid UTF-8, is a
  link or is no regular file is a coverage gap. Not seen: a `supabase` directory that is itself a link, which
  only the count of skipped links shows.
- One configuration rule makes at most 10,000 findings over all files; the first in file order are kept, and a
  coverage entry says the rest are left out.
- With one configuration file, its Data API schema list is a source of the exposed schemas (after the flag,
  `nightwell.config.json` and the database setting), and an enabled Postgres Auth hook raises the matching
  `db.auth.hook-function` finding to `certain`.
- A rule pack may use the matcher kind `config-key`; the report gains the input status `project-config` in use,
  the location input `project-config` and the categories `project-config` and `edge-function`.
- TOML files (`config.toml`, `Pipfile`, `pyproject.toml`) are read by `smol-toml`, bundled with the package.
  A TOML manifest that is not valid TOML is now reported as not checked where it names an SDK package.

### Code findings and database objects (Phase 4)

- With a database and code in one audit, a code finding carries `reaches`, the table, view, function or bucket
  its call names, where that is static and in the snapshot; `audit --verbose` shows it on a line under
  the finding. Finding ids, counts and severities are unchanged, and `schema_version` stays 1.
- The code data of a rule pack gains `database_links`.
- Known limit: a report over 64 MiB is refused by `render`, though `audit` writes it: about 48,000 findings reach
  that size.

### Dependency score (Phase 5)

- The report and the terminal summary give a dependency score for each feature area: a band (none, low,
  medium or high), the items counted by confidence, severity and tie kind, and, for the database and REST
  areas, the share of objects a tie touches. An area whose inputs were not scanned reads `not scanned`.
- The thresholds are a judgement, not a measurement. The score is not an effort or time estimate, and
  Nightwell gives none. There is no overall number.
- The report gains the optional field `score`; `schema_version` stays 1.

### Compatibility shims (Phase 6)

- Seven shims ship as data (`roles`, its variant `roles-no-bypass`, `auth-helpers`, `extensions-schema`, `auth-users`, `self-check` and `no-bypass-policies`), with a loader and an emitter of their apply and removal scripts.
- `nightwell shims --out <dir>` writes the shims one database needs, in apply order, with `index.json`; it applies nothing. `--no-bypass-role` writes the variant for services that allow no bypass role.
- A live test checks policies on user tables outside managed schemas: the same cases decide the same on the demo project and on stock PostgreSQL 17 with the shims applied. It also checks that what fails to load is what the report says no shim covers, or depends on it; the platform's own default privileges are not reported and fail on a stock server.
- Two new database rules report a row-level security policy for a platform role (`db.roles.policy-to-platform-role`, severity `needs-replacement`) and a call to a `pgsodium` function from outside its schema (`db.ext.pgsodium-call`, severity `needs-redesign`).
- The per-table policy script of `--no-bypass-role` warns about a table that does not exist when it runs, leaves it closed to `service_role` and goes on; applying it again adds the policy.
- A database finding that a shim covers names it (`shim`), and the score splits each confidence into items covered by a shim and items to resolve one by one (`resolutions`). Both fields are optional; `schema_version` stays 1.
- Three new database rules report a trigger on a table of the `auth` (other than `auth.users`), `storage` or `realtime` schema, at severity `needs-redesign`. A trigger that calls a function of that same schema, as its trigger function or in its WHEN condition, is not matched, and triggers on extension tables are not covered. The resolutions of the storage and Realtime policy rules say that no service enforces the policy on plain PostgreSQL, and that of the `auth.users` trigger rule says what happens where the table is absent. The resolution of the database-webhook trigger rule says that the trigger cannot be created where its function is absent, and that writes which fire it fail where the function exists but what it calls is absent.
- An audit of a database that carries the shims recognises them by their marker: their objects give no finding and do not count as the platform, and the report lists each installed shim with its state (`in-use`, `removable`, `outdated`) and what of yours still depends on it (`installed_shims`). The snapshot gains `comments[].shim`, which holds a comment only when it is wholly a shim marker. Both fields are optional; `schema_version` stays 1. The per-table policies of `no-bypass-policies` are not recognised.

### Migration plan and options (Phase 7)

- The report gains the optional field `plan`: the steps the scanned ties call for, in layers, each with its
  findings, why it is there and what it comes after; `schema_version` stays 1. It gives no estimate and names
  no destination.
- An options catalogue ships as data for auth, storage, realtime, edge functions and the REST layer, with
  published inclusion criteria; entries are listed by name, without ranking.
- `nightwell plan [directory]` takes the inputs and flags of `audit` and prints the plan alone: in the
  terminal, as JSON (the whole report) or as a Markdown checklist. `--no-shims` plans without interim shims.
  Both text forms give counts of ties by tie kind and say how many portable findings are left out.
  The terminal summary of `audit` points to the command.
- In both text forms, a step's interim shim that is already on the scanned database, or has a variant there,
  is marked so, with the state (`outdated`, `in use`, `removable`); the plan object is unchanged.
- An installed shim that is a variant names its original (`installed_shims[].variant_of`, optional;
  `schema_version` stays 1).

### HTML and Markdown reports (Phase 8)

- `audit` and `render` write the report as Markdown or as one self-contained HTML page (`--format markdown`
  or `html`; for `audit` also the configuration file's `format`). The listings and `plan` take no new form.
- Both forms hold the same sections: summary, coverage, what was not assessed, scores, findings, migration
  plan, shims, suppressions, method, what a tie is and independence.
- The HTML page loads nothing, carries a content security policy and filters the findings by area, severity,
  confidence and tie kind; without scripts every finding is shown.
- The HTML page is checked in a real browser with an automated accessibility check (WCAG 2.2 A and AA rules).
- `--verbose` lists every subject in the Markdown report too.

### SARIF and annotations (Phase 9)

- `audit`, `render` and `check` write SARIF 2.1.0 (`--format sarif`); `check` also writes CI annotations
  (`--format annotations`). No result is an `error`, and `check` says how each stands to the baseline.
- `nightwell check [directory]` fails (exit 1) on a tie that the committed gate baseline does not record;
  `--update-baseline` writes the baseline. The threshold is `--fail-on` or `gate.fail_on`.
- `check --trusted-ref <ref>` takes the configuration and the baseline from a trusted commit with `git`, and
  also fails on a change to what decides the gate, on a coverage gap the baseline does not record and on
  newly unread files.
- `docs/ci-recipe.md` gives a GitHub Actions workflow for the gate against a local stack.
- A weekly drift watch runs the fixture on the newest Supabase CLI and images and reports in one issue what
  differs from the committed snapshot; a workflow file says how to move to a newer release.

### Packaging (Phase 10)

- A rule pack whose format is a whole number this version does not read is refused (exit 2) with its format,
  the one read and what to do.
- The terminal form of `check` states the rule pack's version.
- Tests hold the published files to a committed list and their size to a budget, and show that an audit of a
  snapshot and of files attempts no network access. For an audit of a database they show the same of
  everything but the collector, whose own connections are not watched.
