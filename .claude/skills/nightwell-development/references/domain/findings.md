# Findings

Contents (read the section the task needs): `#severity`, `#confidence-and-target`, `#tie-kind`,
`#categories`, `#feature-areas`, `#the-finding`, `#subject-conventions`, `#the-report`,
`#the-catalog-snapshot`.

The definitions are confirmed by the owner (`ROADMAP.md`, Phase 2) and defined once in `src/model/`
(R6): the enumerations in `src/model/enumerations.ts`, the finding and its id in `src/model/finding.ts`,
the catalog snapshot in `src/model/snapshot.ts`, the report in `src/model/report.ts`, the typed errors
in `src/model/errors.ts`. The JSON Schemas in
`schema/` are generated from the model by `npm run schemas`; never edit them by hand. Report, snapshot,
rule file and pack manifest each carry `schema_version: 1`.

The snapshot header and the report carry `tls`: `verified`, `unverified` (`--tls-no-verify`) or `none`
(no TLS, a local connection). A `ConnectionError` carries `failure` (one of `CONNECTION_FAILURES`) and
`hint`, the pack's hint or null; its message is a fixed sentence plus the hint, never text from the
server or the connection string.

The snapshot header and the report also carry `connecting_role` (in the report, `null` when no database
was given), a `RolePosture` of four booleans
(`superuser`, `bypass_rls`, `owns_user_tables`, `can_write`) read by `queries/connecting-role.sql`; the
role's name is never kept. The query reads only world-readable catalogs, and a scan that cannot read it
stops with a fixed message, so no snapshot lacks the field. When any flag is true, the terminal summary
and one standard-error line (kept by `--quiet`) say so in the words of `src/model/posture.ts` and point
to `sql/scanner-role.sql`. `can_write` is true when the role holds delete or truncate on a table outside the system schemas, or
insert or update on a non-dropped column of one (by a column grant or a table grant), where `PUBLIC` holds
that privilege neither on the table nor on that column: a grant every role has is not counted, and a
`PUBLIC` grant on one column hides only that column.

## Severity

| Severity            | Meaning                                                  |
| ------------------- | -------------------------------------------------------- |
| `portable`          | Moves to plain PostgreSQL unchanged                      |
| `needs-replacement` | Works once a like-for-like substitute or shim exists     |
| `needs-redesign`    | Depends on a platform service with no drop-in equivalent |

Stock PostgreSQL of the fixture's major version is the yardstick for `portable`, not a recommended
destination. Every rule's severity is the owner's call.

## Confidence and target

- Confidence has three steps: `certain`, `probable`, `possible`. Static analysis and text matching cannot
  always prove a tie; the report says so.
- `target` is separate: `static`, `dynamic` or `unknown`.

## Tie kind

`postgres-extension`, `open-source-service`, `hosted-platform`. A `portable` finding has no tie kind
(`null`); every other finding has one. Tie kind appears beside every count, and ties to open source
components are never summed with ties to the hosted platform (R11).

## Categories

`function-call`, `role-reference`, `object-reference`, `policy-on-platform-table`, `publication`,
`extension`, `outbound-request`, `api-exposure`, `role-setting`.

## Feature areas

Database, auth, storage, realtime, edge functions, REST layer. These names are the one exemption from
R2.

## The finding

Fields: `id`, `rule_id`, `area`, `category`, `severity`, `confidence`, `tie_kind`, `target`, `subject`,
`location`, `evidence`, `message`, `sources`. The location of a database finding is `{ "input":
"database" }`; code locations arrive with the code scan. Evidence holds the `fact_source`
(`catalog-dependency`, `token-stream`, `transitive`), the matched text and, for transitive evidence
only, the path of display names (`subjectDisplay`).

The id is the first 16 lowercase hexadecimal characters of the SHA-256 of `nightwell-finding-v1`, the
rule id, the subject kind, the qualified name, the signature and the parent, joined by NUL (an absent
signature or parent is the empty string). The qualified name is `schema.name`, or the name when the
schema is null. Object ids, line numbers, the message, the severity and the pack version are never
part of it, so an id survives a re-scan and a new pack. Rule ids are dotted lower case
(`db.<family>.<name>`) and never reused. One subject exists per identity
(kind, qualified name, signature, parent), however many sources state it. The qualified name is joined
unquoted, so two identities that differ only in where a dot falls (`"a.b".c` and `a."b.c"`) share an id;
this is kept by owner decision (2026-12-11), and code that keys on the id (suppressions,
`configWarnings`) must not assume ids are unique.

## Subject conventions

A subject is `kind`, `schema`, `name`, `signature`, `parent`. The kind is one of `SUBJECT_KINDS`;
`function` is the routine kind. Per kind:

| Kind                                                                       | Convention                                                                                                                                                                                |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| policy, trigger, constraint, column, column-default, rls, replica-identity | `parent` is the table's qualified name                                                                                                                                                    |
| publication-table                                                          | `schema` and `name` are the table; `parent` is the publication                                                                                                                            |
| grant                                                                      | `schema` and `name` are the object (for a column grant `name` is `table.column`); `signature` is the routine's identity arguments on a function; `parent` is `<on>:<grantee>:<privilege>` |
| default-privilege                                                          | `schema` is the schema or null; `name` is the object type; `parent` is `<grantor>:<grantee>:<privilege>`                                                                                  |
| cron-job, vault-secret, queue, foreign-server, bucket                      | `schema` is null; `name` is the job, secret, queue, server or bucket name (a bucket's id when it has no name)                                                                             |
| user-mapping                                                               | `schema` is null; `name` is the server; `parent` is the role; displays as `<server> (<role>)`                                                                                             |
| security-label                                                             | `schema` is the object's schema or null; `name` is the label's object name without the schema (`table.column`)                                                                            |
| type                                                                       | `schema` and `name` are the type; no parent or signature                                                                                                                                  |
| role-setting                                                               | `schema` is null; `name` is the role; `parent` is the setting name                                                                                                                        |

For a grant, `on` is one of table, column, function, schema, sequence, database, type.

The display name, `subjectDisplay` in `src/model/finding.ts`, is the one text of a subject for a person: the
`{subject}` of a message and the subjects of the terminal summary. A policy, trigger, constraint, column,
column default, row-security flag or replica identity prints as `<parent>.<name>` (`public.shelves.id`); a
grant as `<on> <object> to <grantee> (<privilege>)`, the object with its identity arguments on a function; a
function as `schema.name(arguments)`; default privileges as `default privileges of <grantor> in <schema or
all schemas> on <object type> to <grantee> (<privilege>)`; an extension as its name and a role setting as
`<role> (<setting>)`; everything else, a publication table included, as `schema.name`. It is not encoded: each
renderer encodes it. The grantor of default privileges may hold a colon; the grantee of default privileges
is taken to hold none, because the parent `<grantor>:<grantee>:<privilege>` is read from the right.

`TABLE_SCOPED_KINDS` and `splitParent` (`src/model/finding.ts`) are the one definition of which subject kinds hang on
a table and of how a grant's parent splits; the pseudonymizer shares them.

## The report

`AuditReport` records the tool version, `pack` (`version`, `format_version`, `digest`, which is `sha256:`
and the hex digest of the built-in pack's files, and `external`: the name, version and digest of each
external pack loaded), the label, `config` (the configuration file applied: `path` relative to the
working directory, `digest`, and `rules_off`, each with an id and a reason; `null` when no file
applied), `tls` and `connecting_role` (copied from the snapshot), `platform` (`deployment`, `basis`,
`inventory` and `hosted_reference`; the values and how they are chosen are in
`rule-files.md#platform-inventory`), the status of each input (`database`, `code`, `project-config`:
`scanned`, `not-provided` or `incomplete`), the exposed schemas with their source (`flag`, `config`,
`setting`, `assumed`), the coverage entries (each query's status and row count), the rules that fired
(sorted by id, each with `since`, the pack version it arrived in, `pack`, which is `built-in` or the
external pack's name, and `wording`, present only for a rule with a self-hosted override), the findings
(sorted by area, rule id, id) and what was not assessed. When no database was given (`analyze(null, ...)`),
`tls`, `connecting_role`, `platform` and `exposed_schemas` are `null`, the database input is
`not-provided`, `coverage`, `rules` and `findings` are empty and `created_at` is the time of the run; which
runs give none is decided by `databaseRequested` (`src/cli/db-source.ts`). A finding may carry `suppression` (`reason`,
`expires`, `expired`); a suppressed finding stays in the report.
The exposed schemas come from `--exposed-schemas` (`flag`), else from the configuration file's
`exposed_schemas` (`config`), else from a role or database setting of the pack's
`exposed_schemas_setting` whose value was kept (`setting`, the first role setting, then the first
database setting), else from the pack's `exposed_schemas_default` (`assumed`). The database input is
`incomplete` when any coverage entry is not `complete`; a closure cut at its cap adds the entry `closure`
with the status `limit-exceeded`. `not_assessed` is the fixed list `NOT_ASSESSED` in `src/model/report.ts`.
`created_at` is volatile and never compared. A coverage status other than `complete` is a gap in the
result, never an empty result.

### The terminal summary

`render(report, "terminal", options)` in `src/report/terminal.ts` prints, in order: a header (pack version,
label); a warning when `tls` is `unverified`; a warning on the connecting role's posture, when it has one;
the inputs; when a configuration file applied, its path, digest and the count of rules switched off; the
platform lines, with the hosted reference; the counts; the findings grouped by area and rule, followed by
a count of the findings suppressed by `<path>` when any suppression has not expired; the experimental
section; coverage gaps; what was not assessed; the rule pack version, a line for each external pack
(name, version, digest) and a note when a rule carries the wording `hosted-deployment-unknown` (a
self-hosted wording exists, but the deployment is unknown, so the hosted one is used); the two fixed
statements of R11; and the next-step commands. A finding whose suppression has not expired is left out of
the listing and the counts, and the JSON report keeps it; an expired suppression shows its finding again,
listed with ` (suppression expired)` after its subject.

- Ties are counted in two blocks that are never added together: by severity (`needs-redesign`,
  `needs-replacement`) and by tie kind. Each total row sums down one column only. Portable findings have
  no tie kind and are counted in their own column.
- The platform lines state the deployment, the inventory state and the basis. On a Supabase deployment
  (`hosted` or `self-hosted-or-local`) whose inventory `differs`, they say that findings on managed-schema
  objects and database-level grants the inventory does not list are capped at probable; when it is `none`,
  that objects in the managed schemas were skipped. No such note is printed when it is `matched`, or when
  the deployment is `not-supabase` or `unknown`.
- Rules whose status is `experimental` are listed in a separate section and are not in the counts.
- A group shows the rule title, id, severity, tie kind, count and the first three subjects; `verbose`
  lists every subject with its confidence and evidence path. Severity is always a word; colour (SGR only)
  is decoration and is on only when `color` is set.
- Every value from the report is encoded by `encodeForTerminal` in `src/report/encode.ts` (R10): every
  control, format (bidirectional, zero-width, tag), line and paragraph separator character and every lone
  surrogate becomes `\xNN`, `\uNNNN` or, beyond the basic plane, `\u{NNNNN}`, and a backslash becomes
  `\\`. The CLI uses the same function for every value it echoes, and echoes no connection string (R9): a
  path or argument that parses as a URL with a user name or password, starts with `postgres:` or
  `postgresql:` (with or without `//`), or holds a keyword/value `password=`, is shown as
  `<a connection string>`. This is default-deny: a real file whose name merely looks like one (say
  `password=1.json`) is still read and written, but is named by the placeholder in every message,
  including the note that it was written. The character set is defined once, in `src/model/canonical.ts`, and
  shared with the JSON form.
- The width is 100 characters unless the `width` option gives another, and never below 80. The counts
  table has fixed columns with `|` between its three blocks; every other line is wrapped, or cut with a
  closing `…`, to the width, and the header joins its parts with `·`. The same report and options give the
  same text.

When every input is `not-provided`, one sentence saying the database was not scanned replaces the counts,
the findings, the experimental section and the coverage gaps, the platform lines are absent, and `Next:`
holds only the command that adds the database.

## The catalog snapshot

`CatalogSnapshot` holds redacted text only: literals and long numbers are placeholders, definitions are
token lists, and nothing in it identifies a host, a project or a user (R9). Every array is sorted
canonically by the collector.

Beside the objects, the snapshot holds three kinds of fact that are not objects:

- `privileges`: what each role the rule pack names may do — `on` is `relation` (granted `SELECT`,
  `INSERT`, `UPDATE`, `DELETE`), `function` (`EXECUTE`, with `signature` the identity arguments, as in
  `routines`) or `schema` (`USAGE`); `granted` is sorted and a row with nothing granted is omitted.
  A partition's row is its root's.
- `database_settings`: settings that apply to a database for every role, with the value redacted as a
  role setting is.
- Configuration sections, each read only after the relation pre-check passes (otherwise a named gap in
  `coverage`): `cron_jobs` (name, schedule, `command` as the redacted token stream, literals
  redacted, null over the field cap or the token cap; `over_cap` when the command passed the field cap), `vault_secrets` (name only, never the
  secret), `queues`, `buckets`, `foreign_servers` (with the extension that owns the wrapper's handler),
  `user_mappings` (server and role, never options) and `security_labels` (provider, object type and
  where it sits, never the label). The label's subject kind is `security-label`.
- `platform_migrations` (`auth`, `storage`): the newest `auth.schema_migrations.version` and
  `storage.migrations.name`, read after the same pre-check; each is null when the table is absent, not
  readable or holds no plain identifier. With the extension versions and the server version they are
  the platform fingerprint. The header's `platform_host` says whether the connection host matched the
  pack's platform host shapes; a snapshot read from a file keeps what the file says.
- `dependencies` and `comments` refer to objects by subject; a dependency on a sequence, or on an
  object of a kind not listed in `SUBJECT_KINDS`, is dropped.
