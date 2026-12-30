# Findings

Contents (read the section the task needs): `#severity`, `#confidence-and-target`, `#tie-kind`,
`#categories`, `#feature-areas`, `#the-finding`, `#subject-conventions`, `#the-report`, `#the-gate`,
`#the-catalog-snapshot`.

The definitions are confirmed by the owner (`ROADMAP.md`, Phase 2) and defined once in `src/model/`
(R6): the enumerations in `src/model/enumerations.ts`, the finding and its id in `src/model/finding.ts`,
the catalog snapshot in `src/model/snapshot.ts`, the report in `src/model/report.ts`, the typed errors
in `src/model/errors.ts`. The JSON Schemas in
`schema/` are generated from the model by `npm run schemas`; never edit them by hand. Report, snapshot,
rule file, pack manifest and shim index each carry `schema_version: 1`; the shim index's shape is in
`src/model/shim.ts` and described in `shims.md`.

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
`extension`, `outbound-request`, `api-exposure`, `role-setting`, `client-creation`, `sdk-call`,
`superseded-package`, `environment-variable`, `gateway-request`, `data-access-path`, `generated-artefact`, `project-config`, `edge-function`.

## Feature areas

Database, auth, storage, realtime, edge functions, REST layer. These names are the one exemption from
R2.

## The finding

Fields: `id`, `rule_id`, `area`, `category`, `severity`, `confidence`, `tie_kind`, `target`, `subject`,
`location`, `evidence`, `message`, `sources`. The location of a database finding is `{ "input":
"database" }`; that of a code finding is `{ "input": "code", "file", "line", "column", "symbol" }`, the file
relative to the scanned directory, line and column from 1 and `symbol` the enclosing symbol, null at module
level. That of a configuration finding is
`{ "input": "project-config", "file", "key" }`, with no line. Evidence holds the `fact_source` (for the database `catalog-dependency`, `token-stream`, `transitive`;
for code `data-flow`, `type-annotation`, `framework-convention`, `call-shape`, `literal`; for configuration `config-file`), the matched text and, for
transitive evidence only, the path of display names (`subjectDisplay`). For code the matched text is the
normalised call, the package of an import, the pack's own type names for a file's
declarations, the pack's own host, path or prefix pattern for a literal, or the
variable's name (`?` for one that may not be shown).

The id is the first 16 lowercase hexadecimal characters of the SHA-256 of a JSON array: the domain
`nightwell-finding-v2`, then for the database the rule id, subject kind, schema, name, signature and parent,
and for code the rule id, `code-call`, file path, enclosing symbol, normalised call and ordinal (for an
import, `code-import`, no symbol and the package in place of the call; for a literal or an environment name,
`code-literal` or `environment-name` and the matched text in place of the call; for a file's declarations,
`source-file`, no symbol and the matched names in place of the call; for a function directory,
`edge-function` and its path, with no symbol; for a configuration key, the rule id, `config-key`, file and shown key,
with no ordinal). The ordinal
counts from 1, in source order, the calls of one rule that share file, symbol and normalised call. Object ids,
line numbers, the message, the severity and the pack version are never part of it, so an id survives a
re-scan, a new pack, and inserted or reformatted lines. Rule ids are dotted lower case
(`db.<family>.<name>`, `code.<family>.<name>`, `config.<family>.<name>`) and never reused. One database subject
exists per identity (kind, qualified name, signature, parent), however many sources state it.

The normalised call is `client`, then each member up to the matched call, with the target after the first
member that takes one. `then`, `catch` and `finally` end the chain, so a call that is waited for in either way
is one call; what their callbacks receive is not followed unless it is for another reason. A member that is
not written as an identifier, or looks like a key, is `?`, and a symbol with such a part is null or the
enclosing named one.

A database finding whose rule a compatibility shim answers carries `shim`, the shim's id (`shims.md`, which also
lists the exceptions). The key is present only then and changes no id, order, count, severity or confidence.

A code finding of an audit with a database, scanned or from a snapshot, can carry `reaches`: the subject of the
object its call names, built as the database subject of that object is. The key is present only then, and
changes no id, order, count, severity or confidence. Which calls name an object is the pack's `database_links`
(`src/engine/database-links.ts`). The name and schema are literals or constants of the project; a relation is a
table, view, materialized view, foreign or partitioned table (no sequence), a routine a function (`signature`
null when overloaded), a bucket found by its id. There is no `reaches` for a name that is dynamic, may not be
shown or is not in the snapshot, for a path naming more than one object, for confidence `possible`, or for a
call without a schema when any factory call visibly passes a property of `client_schema_options`. An options
object the scan cannot read does not count. A listener filter with a spread or a computed key that cannot be
read names nothing that can be told. Every finding of one listener chain carries the table that chain listens
to, a presence call too. A value that can hold one of several queries the scan recognises is linked only where
all of those name the same object; there is none where a `schema_member` call is one of several receivers, where
the receivers differ by a member, or behind more than 1,000 such calls. A schema given only as a type argument
of an annotation is not seen, so the link is to the default schema. `audit --verbose` adds a `reaches <kind> <name>` line under
such a finding. A link can be wrong where an object is written to after it is made (`f.table = ...`,
`Object.assign`), where a subclass overrides a field the call reads through `this`, where a place holds more
than `MAX_VALUES` values (a coverage gap says so), where a value can hold a recognised query or one made on a
client the scan does not recognise (the recognised one alone is linked), and for a call on a client of another
project: which project a client belongs to is not tracked.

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
| code-call                                                                  | `schema` and `signature` are null; `name` is the normalised call; `parent` is the file path; displays as `<call> in <file>`                                                               |
| code-import                                                                | `schema` and `signature` are null; `name` is the package; `parent` is the file path; displays as `<package> in <file>`                                                                    |
| code-literal                                                               | `schema` and `signature` are null; `name` is the pack's pattern; `parent` is the file path; displays as `<pattern> in <file>`                                                             |
| environment-name                                                           | `schema` and `signature` are null; `name` is the variable or `?`; `parent` is the file path; displays as `<name> in <file>`                                                               |
| source-file                                                                | `schema` and `signature` are null; `name` is the pack's type names, sorted; `parent` is the file path; displays as `<names> in <file>`                                                    |
| edge-function                                                              | `schema` and `signature` are null; `name` is the directory's name or `?`; `parent` is the entry or first source file                                                                      |
| config-key                                                                 | `schema` and `signature` are null; `name` is the shown key path; `parent` is the configuration file                                                                                       |

For a grant, `on` is one of table, column, function, schema, sequence, database, type. The relation of a
column grant is read from its `table.column` name up to the first dot, so a relation whose own name contains
a dot is cut there, as the joined name is ambiguous.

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
`scanned`, `not-provided` or `incomplete`), `code` (see "The code scan"), the exposed schemas with their source (`flag`, `config`,
`setting`, `assumed`), the coverage entries (each query's status and row count), the rules that fired
(sorted by id, each with `since`, the pack version it arrived in, `pack`, which is `built-in` or the
external pack's name, and `wording`, present only for a rule with a self-hosted override), the findings
(sorted by area, rule id, id) and what was not assessed. The optional `score` holds the dependency score by
area (`score.md`); a report written before it existed has none. When no database was given (`analyze(null, ...)`),
`tls`, `connecting_role`, `platform` and `exposed_schemas` are `null`, the database input is
`not-provided`, `rules` and `findings` hold what the code and configuration rules find, `coverage` holds the
gaps of the code scan and of the project configuration (all three empty from `analyze` itself) and `created_at` is the time of the run; which
runs give none is decided by `databaseRequested` (`src/cli/db-source.ts`). A finding may carry `suppression` (`reason`,
`expires`, `expired`, and `by: "inline"` when an inline directive suppressed it rather than the configuration
file); a suppressed finding stays in the report. The optional `installed_shims` lists each shim the database
carries (`id`, `variant_of` for a variant only, `version`, `shipped_version`, `state`, `dependents` as subjects) and is absent when there is
none; `state` is one of `INSTALLED_SHIM_STATES` (`shims.md#shims-on-the-target`).
The exposed schemas come from `--exposed-schemas` (`flag`), else from the configuration file's
`exposed_schemas` (`config`), else from a role or database setting of the pack's
`exposed_schemas_setting` whose value was kept (`setting`, the first role setting, then the first
database setting), else from the project's own configuration file (`project-config`,
`rule-files.md#code-rules`), else from the pack's `exposed_schemas_default` (`assumed`). The database input is
`incomplete` when any coverage entry is not `complete`; a closure cut at its cap adds the entry `closure`
with the status `limit-exceeded`. `not_assessed` is the fixed list `NOT_ASSESSED` in `src/model/report.ts`.
`created_at` is volatile and never compared. A coverage status other than `complete` is a gap in the
result, never an empty result.

### The code scan

`scanProject` (`src/codescan/scan.ts`) reads the project of the working directory, with or without a
database: it says what was read, skipped and missed, and what calls it followed. `analyze` returns
`code: null` and the code input `not-provided`; the CLI joins the scan to the report, then the findings of the
code rules (`joinCode` in `src/engine/code.ts`). The input is `not-provided`, with `code` `null`, when no file
of interest, no gap, no ignored entry and no link is found, `incomplete` when there is any gap (exit 4 without
`--allow-gaps`), else `scanned`.

`code` holds `units` (`path`, `name`, `sdk_packages` as `name`, `range`, `locked`), `files` (`parsed`,
`skipped`, `failed`, counting source files), `ignored` (the count skipped by each of `default`,
`gitignore`, `config`) and `links_skipped`. Paths are relative with `/`; the root unit is `.`. Source files
end in `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`, `.vue`, `.svelte` or `.astro`, and `.js`
may hold JSX.

The scan then links the files and follows clients through them (`src/codescan/resolve.ts`,
`src/codescan/tsconfig.ts`, `src/codescan/track.ts`). `calls`, `factories`, `directives` and `imports` of the `Scan`
hold what it finds; the code rules read `calls`, `factories` and `directives`. An entry of `imports` is a place that
names a package (`file`, `line`, `column` from 1, `package`, `typeOnly`): a static, side-effect or re-export form, or
an `import x = require()`, or an `import()` or `require` of a literal. It holds the package name, not the specifier,
and only a name of the shape a registry writes: of the unresolved aliases and virtual modules, only those without
the shape of a package name give no entry.

A specifier is followed to a relative file; through `paths`,
`baseUrl` and the `extends` chain of the nearest TypeScript or JavaScript project configuration; to a
workspace package; to the alias a framework gives (`$lib` when the unit declares `@sveltejs/kit`; `~`, `@`,
`~~`, `@@` when it declares `nuxt`, a `paths` entry winning); or through the import map of the nearest Deno
configuration. An `https` module URL under one of the pack's `module_urls` is the package its path names; the
version and query are not kept. A URL with a build or registry prefix before the name, such as v135, is not
followed. A URL with the prefix gh, jsr, pr or stable (esm.sh) or pin (Skypack) can give an import entry under the
prefix's name. In a unit that declares `nuxt`, a call of a name that nothing binds is the export of that name by
one file directly in the unit's composables directory, at the unit's root or under its app directory; a name that
two such files export, a barrel file included, gives nothing. The files under the unit's server directory get none,
and an argument passed through such a function is no surer than the function. A framework's accessor of the same
name still counts.
Nothing is executed. An `extends` that is relative, or names a package of the workspace, is read
whatever its `.json` name. An extended file that is ignored is treated as a missing one, so the result does not
depend on whether the project was built; neither is a gap. A symbolic link, a non-regular file or a file that
cannot be read is one. A configuration that extends a package from outside the project is not. Each call on a client is `certain` (the
value comes from a factory), `probable` (an annotation, or an accessor or composable of a framework that the unit declares)
or `possible` (an unresolved receiver with one of the pack's names, or one that only a composable resolves, to
something other than a client). An accessor that gives no client is itself recorded as a `probable` factory call.

Of the literal arguments and member names of a call, only a target (the first argument of a method the pack
lists in `target_methods`, a literal or a constant of the project), a member name and a part of a symbol are
shown (R9). Each is at most 128 characters with no control character and holds no URL and no email address;
a member name and a part of a symbol are written as identifiers are too. A target that may not be shown is
`unknown`, has no name and is `?` in the call. No other argument text reaches a finding, a report, a coverage detail or a message; arguments stay in
memory for the `sdk-argument` matcher.

`mayBeShown` (`src/engine/shown.ts`) is the rule for these and for every other free text of the project that
is shown: it holds no connection string and matches none of the pack's `key_shapes`. It applies to the reason
of a directive (refused: the finding stays, with a warning), to the label, the exposed schemas and the reasons
of the configuration file (the file is refused, exit 2), to the problems reported for that file (replaced by
fixed words), and to a unit's name, a version range and a locked version (`null`). Paths of files and
directories are not filtered: they locate what is reported. The email address is refused by `shownText`
alone, the rule for the literals above, so a reason or a package name may hold one.

Not followed: arrays, method names computed from anything but a literal, clients made through other packages
(a state hook or a context then gives `possible` at most), generated configuration that is not in the project
or is ignored, the `references` of a project configuration, the source directory or aliases a framework's own
configuration changes, the `imports` of a `package.json`, and URL specifiers of other hosts. The later call of a bound method
is not seen. A name shared by two script blocks of one component is not linked.

The configuration files are read besides (`readProjectConfig`, `src/codescan/project-config.ts`): in each
directory of the pack's name, a JSON form before TOML, which is then not read. Two JSON forms, or a chosen file
that cannot be read, is not valid UTF-8 or cannot be parsed, is a gap of the query `project-config`, and no
other form is read instead. A chosen file that is a link or no regular file, and that no ignore source
matches, is never opened and is such a gap; a configuration directory that is itself a link is not looked into,
and only the count of skipped links shows it. Each is
parsed in the parser worker, under its time and memory limits. `inputs["project-config"]` is `not-provided` with
no file, `incomplete` with a gap, else `scanned`. One `config.` rule makes at most 10,000 findings over all
files of a run (`MAX_CONFIG_FINDINGS`); the first in file order are kept, and a `limit-exceeded` entry of
`project-config` says the rest are left out.

A TOML manifest of another language is parsed whole; one that is not valid TOML is named by the check for SDK
package names below.

Each gap is one coverage entry of the query `code-files`, `code-manifests`, `code-other-sdks` or `code-tracking`
(a limit of the tracking reached, an extended configuration that is a link, not a plain file or cannot be read, an import map
that is not read), with
the path, and the line and column (from 1) of a syntax error, in `detail`: `unsupported-language` (code in a
language that is not read), `parse-failed` (a file that could not be read as what it is, or a fault of the
tool itself while it reads a file, with the detail `not parsed, internal-error`), `partial` or
`limit-exceeded`. The parser recovers from errors it can continue past, so some invalid code, such as an `assert
{ type: "json" }` import, is accepted. Flow annotations, and decorators after `export` (`export @dec class A
{}`), still fail.

A manifest of another language that names one of the pack's SDK packages as a whole word, with no declaration
of it read, is a `partial` gap that names the file; so is a `package.json` or a pnpm workspace file that pins
a package no manifest depends on, or names one under another key, other than by an `npm:` alias in a
dependency field, which is read as the dependency. The check does not tell a comment or prose from a
declaration, so a mention can cause the gap, and it does not work out a name that is computed. A manifest that
holds a NUL or starts as UTF-16 is not read (`parse-failed`), as is a TOML manifest with a path of more than
32 segments.

The configuration's `ignore` patterns are relative to the directory of the configuration file, and the walk
lists at most 500,000 entries, directories and ignored ones included (`limit-exceeded`).

### The terminal summary

`render(report, "terminal", options)` in `src/report/terminal.ts` prints, in order: a header (pack version,
label); a warning when `tls` is `unverified`; a warning on the connecting role's posture, when it has one;
the inputs; when a configuration file applied, its path, digest and the count of rules switched off; the
platform lines, with the hosted reference; the counts; the dependency score by area (`score.md`, with the
split by resolution beside each row, or under it where the width does not allow); the
findings grouped by area and rule; the
`possible` and experimental sections; when any suppression has not expired, a block of its own counting the
findings suppressed, by `<path>` or by inline directives; when shims are installed, one line for each with its
version, state and count of dependent objects; coverage gaps; what was not assessed; the rule pack version, a line for each external pack
(name, version, digest) and a note when a rule carries the wording `hosted-deployment-unknown` (a
self-hosted wording exists, but the deployment is unknown, so the hosted one is used); the two fixed
statements of R11; and the next-step commands. The last of those commands is `nightwell plan`; its output is described in `plan.md`. A finding whose suppression has not expired is left out of
the listing and the counts, and the JSON report keeps it; an expired suppression shows its finding again,
listed with ` (suppression expired)` after its subject. Without a database and with no findings, a
sentence takes the place of the counts and findings, and coverage gaps are still listed.

- Ties are counted in two blocks that are never added together: by severity (`needs-redesign`,
  `needs-replacement`) and by tie kind. Each total row sums down one column only. Portable findings have
  no tie kind and are counted in their own column.
- The platform lines state the deployment, the inventory state and the basis. On a Supabase deployment
  (`hosted` or `self-hosted-or-local`) whose inventory `differs`, they say that findings on managed-schema
  objects and database-level grants the inventory does not list are capped at probable; when it is `none`,
  that objects in the managed schemas were skipped. No such note is printed when it is `matched`, or when
  the deployment is `not-supabase` or `unknown`.
- Rules whose status is `experimental` are listed in a separate section and are not in the counts.
- Code findings of confidence `possible` are listed in their own section. The only count they are in is the
  score's `possible` row, which never sets a band. Once a code or
  configuration finding is counted, a line under the counts splits them into `certain` and `probable`. Database findings are
  counted whatever their confidence.
- A code finding is listed as `<call> at <file>:<line>:<column>`. Inline suppressions are counted on a line of
  their own, apart from those of the configuration file.
- A group shows the rule title, id, severity, tie kind, count, the shim that answers it (with how many of its
  findings, when not all) and the first three subjects; `verbose` lists
  every subject on a line of its own: the subject, its confidence and its evidence path, cut to the width
  from the path first (a subject too long for its line keeps its start and end), then
  `reaches <kind> <name>` on a further-indented line. Severity is always a word; colour (SGR only) is decoration and is on
  only when `color` is set.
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
  and score tables have fixed columns with `|` between their blocks; every other line is wrapped, or cut with a
  closing `…`, to the width, and the header joins its parts with `·`. The same report and options give the
  same text.

When code was scanned, two `Code` lines give the files parsed, skipped and failed, the count each ignore
source skipped and the links skipped. When the database input is `not-provided`, one statement replaces the
counts, the findings and the experimental section, the platform lines are absent and `Next:` holds only the
command that adds the database. With no code either, the statement says the database was not scanned, and
any coverage gaps follow. With code and no finding, it says no ties are counted because the database was not
scanned and no rule matched the code that was read, and the coverage gaps follow. With findings in code or
configuration, a line says only ties found in the project's files are counted, and the sections follow as
above.

### The HTML and Markdown reports

`render(report, "html")` (`src/report/html.ts`) and `render(report, "markdown", options)`
(`src/report/markdown.ts`) write the same document, `documentOf(report)`, in this order: summary, inputs
and coverage gaps, not assessed, scores, findings, migration plan, compatibility shims, suppressions,
method (tool, scan, configuration, rule pack and the sources by rule), what a tie is, independence.

- **Structure** is in `src/report/document.ts` (the block and inline types) and `src/report/sections.ts`
  (what each section holds); the plan's part is `src/report/plan-blocks.ts`, which `plan --format markdown`
  uses too.
- **Selection** (counted, `possible`, experimental, suppressed, the grouping by area and rule, and what can
  be counted without a database) is in `src/report/select.ts`, shared with the terminal.
- **Wording** that more than one form says is in `src/report/wording.ts`.
- **Escaping.** An inline is this tool's text, a value from outside (shown as code) or a link, and every one
  is encoded. HTML uses `encodeForHtml` and Markdown `codeSpan`, `prose` and `markdownLink`
  (`src/report/markdown-encode.ts`); both make a link only where `linkable` (`src/report/encode.ts`) allows.
- A group's table has no "Evidence path", "Reaches" or "Shim" column when no finding of the group has a
  value for it. Markdown lists the first 20 subjects of a rule unless `verbose` is set; HTML lists all.
- The HTML page is one file: the style and the script of `data/report/` are put inside it, and the script
  only filters the listed findings by area, severity, confidence and tie kind. Without it the filters stay
  hidden and every finding is shown.

## The gate

`src/gate/` compares a report with a gate baseline (`compare`); the shapes are in `src/model/baseline.ts`
and the file formats in [stability.md](../../../../../docs/stability.md#gate-baseline-and-check-formats).
Every finding of the report, and every entry no finding answers, is in one class:

| Class          | Holds                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new`          | A tie the baseline does not record, or whose suppression ended                                                                                              |
| `raised`       | A recorded tie now at or above the threshold that was below it; only a hand-edited baseline gives it                                                        |
| `pack_changed` | As the two above, where the rule detects otherwise than when recorded                                                                                       |
| `unchanged`    | A recorded tie                                                                                                                                              |
| `suppressed`   | A suppressed tie the baseline does not record                                                                                                               |
| `resolved`     | A recorded tie that is gone                                                                                                                                 |
| `not_compared` | With its reason: `input-not-scanned`, `input-incomplete`, `input-not-in-baseline` (for a finding, the database input only), `rule-off` or `stale` (no rule) |

A check fails on these classes; a finding counts when its severity is at or above the threshold and its
rule is not experimental:

| Failing         | When                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `new`           | A finding that counts is new                                                                     |
| `raised`        | A finding that counts was raised                                                                 |
| `pack-changed`  | With `--trusted-ref`: one that counts, of a pack the ref does not have                           |
| `gate-changed`  | With `--trusted-ref`: the head changes what decides the gate                                     |
| `newly-skipped` | With `--trusted-ref`: a file is unread that the baseline does not list, or a submodule has moved |

The ref has the built-in pack when its root `package.json` names `nightwell` at exactly the running version,
and an external pack when `--rules` names a directory of the repository that is byte for byte the ref's.
`newly_skipped` is listed by every check.

The gate change kinds (`GATE_CHANGES`): `config-added`, `config-removed`, `config-moved`,
`config-unreadable`, `exposed-schemas-changed` (in the configuration, or in what the head's project files
give), `threshold-changed`, `ignore-changed`, `rule-off-added`, `rule-off-removed`, `suppression-added`,
`suppression-removed`, `baseline-removed`, `baseline-unreadable`, `baseline-changed`,
`inline-suppression-added`, `rules-changed` and `coverage-gap-added`. The configuration is compared as parsed,
without `label` and `format`.

The baseline records each input's gaps by query and status, and for the code and project-configuration inputs
a `count`: the sum of the coverage entries' `rows`. `coverage-gap-added` (detail: input, query, status) is
given, with `--trusted-ref` only, for a gap the baseline does not record or counts fewer of, in an input it
has scanned. A head that removes one gap and adds another of the same query and status is not seen. A baseline
that counts gaps which are gone hides as many new ones; refresh it from a clean checkout after gaps go away.
An input that is no longer scanned keeps its recorded gaps.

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
- A comment's text is not held: it has a length bucket and `shim`, the whole comment when it is a shim
  marker, else `null` (a snapshot written before the field has none).
- `dependencies` and `comments` refer to objects by subject; a dependency on a sequence, or on an
  object of a kind not listed in `SUBJECT_KINDS`, is dropped.
