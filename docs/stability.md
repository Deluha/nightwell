# Stability policy

## The public contract

- The command-line interface: commands, flags and exit codes.
- The file formats: report, catalog snapshot, rule pack, gate baseline, check result, configuration file and the
  index of a shim directory. Each carries its own schema version.
- Finding ids and rule ids.
- The exported API. It is pinned by `docs/api-report.d.ts`, and a change to that report is reviewed as an
  API change.

Everything else — module layout, internal functions, message wording, the order of unordered output —
may change in any release.

## Commands and flags

| Command                 | Does                                                          | Flags                                                                                                                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audit`                 | Scans a database or reads a snapshot; writes the report       | `--db`, `--snapshot`, `--ssl-ca`, `--tls-no-verify`, `--exposed-schemas`, `--label`, `--config`, `--rules`, `--timeout`, `--allow-gaps`, `--format`, `--out`, `--force`, `--quiet`, `--verbose`, `--color`, `--no-color`, `--no-inline-suppressions` |
| `plan [directory]`      | Scans as `audit` does; prints the migration plan alone        | the flags of `audit`, and `--no-shims`                                                                                                                                                                                                               |
| `check [directory]`     | Scans as `audit` does; fails on a tie the baseline lacks      | the flags of `audit`, and `--baseline`, `--fail-on`, `--trusted-ref`, `--update-baseline`                                                                                                                                                            |
| `snapshot --out <file>` | Scans a database; writes the redacted catalog snapshot        | `--db`, `--ssl-ca`, `--tls-no-verify`, `--timeout`, `--allow-gaps`, `--pseudonymize`, `--out`, `--force`, `--quiet`, `--verbose`                                                                                                                     |
| `shims --out <dir>`     | Writes the compatibility shims a database needs; applies none | `--db`, `--snapshot`, `--ssl-ca`, `--tls-no-verify`, `--timeout`, `--rules`, `--no-bypass-role`, `--allow-gaps`, `--out`, `--force`, `--quiet`, `--verbose`, `--color`, `--no-color`                                                                 |
| `rules list`            | Lists every rule in the pack, with its pack                   | `--rules`, `--format`                                                                                                                                                                                                                                |
| `rules explain <id>`    | Shows one rule's full text, including its self-hosted wording | `--rules`, `--format`                                                                                                                                                                                                                                |
| `reads`                 | Lists every relation, column and function a scan may read     | `--format`                                                                                                                                                                                                                                           |
| `render <report.json>`  | Writes a saved report in another form, without scanning       | `--allow-gaps`, `--format`, `--out`, `--force`, `--quiet`, `--verbose`, `--color`, `--no-color`                                                                                                                                                      |

- `--format` is `terminal`, `json`, `markdown`, `html` or `sarif` for `audit` and `render`, `terminal`,
  `json`, `sarif` or `annotations` for `check` (one of them), and `terminal` or `json` for `rules` and `reads`.
  The default of `check` is `terminal`, also when piped or with `--out`; of the others it is `terminal` when
  standard output is a terminal and `--out` is not given, and `json` otherwise. The JSON report is the
  canonical form.
- The JSON report is the form for programs: its shape follows the report's `schema_version`. The text,
  markup and layout of the terminal, Markdown and HTML forms are not part of the contract and may change in
  any release. HTML and Markdown are written by `audit` and `render`; `plan` has no HTML form.
- SARIF output is version 2.1.0, one run. Its `fingerprints["nightwell/v1"]` and
  `partialFingerprints.primaryLocationLineHash` are the finding id. A `needs-redesign` finding has the level
  `warning`, a `needs-replacement` one `note`, none `error`; a finding the terminal lists apart (experimental
  rule, or possible code finding) has `kind: "review"` and `level: "none"`. The wording and the layout of
  annotations are not part of the contract.
- The exported `OUTPUT_FORMATS` and `OutputFormat` hold `markdown`, `html` and `sarif`; `RenderOptions.verbose`
  applies to the terminal and Markdown forms.
- For `plan`, `--format` is `terminal`, `json` (the report as `audit --format json` writes it) or `markdown`
  (a checklist), and the default is `terminal` wherever the output goes. A configuration file's `format` does
  not apply to it. `--no-shims` plans without interim shims (`plan.shims_assumed` is then false). The
  directory is the one whose code and configuration are read, the working directory when not given; the paths
  of the other flags stay relative to the working directory. An empty argument, or a directory that cannot be read, is exit 2.
  Without `--verbose` the two text forms list only the first subjects of each rule (3 in the terminal, 20 in
  Markdown) and say how many are left out; the JSON report has every finding.
  The wording and layout of the two text forms are not part of the contract.
- `--out <file>` writes a new file with mode 600 and never overwrites one. `--force` replaces an existing
  regular file atomically; a symbolic link is never replaced or followed.
- A report over 64 MiB is refused by `render`, though `audit` writes it: about 48,000 findings reach that size.
- Results go to standard output; everything else goes to standard error. `--quiet` leaves only errors on
  standard error; `--verbose` adds progress lines and lists every subject in the terminal summary, the Markdown
  report and the plan (Markdown lists the first 20 of a rule without it; HTML always lists all).
- Colour is on when standard output is a terminal and neither `NO_COLOR` (non-empty) nor `TERM=dumb` is
  set; `FORCE_COLOR` (non-empty, not `0`) turns it on. `--color` and `--no-color` override all of that, the
  last one given wins, and colour never goes into a file.
- `--ssl-ca <file>` names a PEM file with the certificate authority to trust; a file with no PEM
  certificate is a configuration error (exit 2). `--tls-no-verify` turns certificate verification off,
  prints a warning on standard error that `--quiet` keeps (not printed when the scan is refused before
  connecting), and is refused for a hosted platform host. Neither is accepted with `--snapshot` or by
  `render`, and either is refused (exit 2) for a connection that does not use TLS. The snapshot header
  and the report carry `tls` (`verified`, `unverified` or `none`).
- The snapshot header and the report carry `connecting_role`, four booleans (`superuser`, `bypass_rls`,
  `owns_user_tables`, `can_write`) and no role name. When any is true the terminal summary warns and one
  line on standard error does too, which `--quiet` keeps. The exported API gains `RolePosture` and
  `AuditReport.connecting_role`. `sql/scanner-role.sql` ships with the package.
- When `audit` is given no database, the report's `tls`, `connecting_role`, `platform` and
  `exposed_schemas` are `null`, the database input reads `not-provided`, `rules` and
  `findings` hold what the code and configuration rules find, and `coverage` holds the gaps of the code scan and of
  the project configuration, within `schema_version` 1. The exported types of the four fields include `null`,
  and `analyze` takes `null` in place of a snapshot. No database is given when `--db`, `--snapshot`,
  `--ssl-ca`, `--tls-no-verify` and `--exposed-schemas` are all absent and `NIGHTWELL_DATABASE_URL` is not
  set; a configuration file's `exposed_schemas` does not count. The exit code is then 0, or 4 when any input
  is `incomplete` and `--allow-gaps` is not given.
- `audit` scans the code of the working directory, with or without a database. The report gains `code`
  (`units`, `files`, `ignored`, `links_skipped`; `null` when not scanned) and the coverage statuses
  `unsupported-language` and `parse-failed`, within `schema_version` 1. A code gap makes the code input
  `incomplete`, so the exit code is 4 unless `--allow-gaps` is given. The exported type gains
  `AuditReport.code`; `analyze` returns `code: null` and the code input `not-provided`.
- The report carries `platform` (`deployment`, `basis`, `inventory`); the snapshot carries its inputs
  (`header.platform_host`, `platform_migrations`), not the derived value. The pack gains the platform
  inventory (`inventory_format_version: 1`). The exported API gains `DEPLOYMENTS`, `INVENTORY_STATES`,
  `DEPLOYMENT_BASES`, the types `Deployment`, `DeploymentBasis`, `InventoryState`, `PlatformReport`,
  `PlatformInventory` and `PlatformFingerprint`, `AuditReport.platform` and `RulePack.inventories`.
  `PackManifest.platform.signature` and `PackManifest.platform.tooling_schemas` are required fields
  of the pack manifest format.
- The pack manifest's `platform.hosted_reference` is a required field: `none`, or the date
  (`YYYY-MM-DD`) of the hosted-project snapshot the rules were checked against. The report's
  `platform` carries it as `hosted_reference`, and `PlatformReport` and `PackManifest.platform` gain
  it.
- `snapshot --pseudonymize` replaces the names of your own objects (schemas, relations, columns,
  routines, roles, settings, signatures) with `p_` and 12 hex digits of an HMAC-SHA256 under a
  random 32-byte key, one pseudonym per name. A name that a built-in rule or the platform data
  uses stays; every other name, PostgreSQL's own setting and function names included, is replaced.
  The platform's own objects stay by position: a relation, routine or grant keeps its name where
  an inventory lists it or the schema is a platform schema, and so do its columns. Every policy,
  trigger and constraint name is replaced, the platform's own included, as the inventory lists
  none. A user name equal to a kept name (a value a rule matches, a built-in name such as a column
  `name` or `role`) stays readable, and so does a column a person adds on a platform table, a
  keyword-named variable or alias found only in a routine body (`declare location text`), and a
  keyword called bare, unless it names a routine that was renamed. When a routine with a keyword
  name is renamed, every bare call of that word is renamed, the built-in's included. A
  keyword-named relation after a word that introduces a relation (`into`, `references`, `table`)
  is renamed. A user name equal to a keyword (a column `create`, say) renames that keyword
  wherever it stands in a routine body or expression, except `into`, `references` and `table`.
  The key is made for the run and discarded, so a pseudonym cannot be reversed. Names that only a
  pack given with `--rules` matches may be pseudonymized, so such rules can miss on a shared
  snapshot. The snapshot format is unchanged. `audit` does not accept the flag.

## The gate

- `check [directory]` compares its findings with the gate baseline by finding id: `--baseline <file>`, else
  `nightwell.baseline.json` in the scanned directory. Without a baseline it exits 2; `--update-baseline`
  writes one and gives no verdict. With incomplete coverage and no `--allow-gaps` it writes nothing and
  exits 4. `--out` may not name the baseline. What is compared and what fails is defined in
  [findings.md](../.claude/skills/nightwell-development/references/domain/findings.md#the-gate).
- The threshold is `--fail-on <severity>`, else `gate.fail_on` of the configuration file, else
  `needs-replacement`.
- `--trusted-ref <ref>` takes the configuration file and the baseline from a commit, branch or tag, at the
  paths the head would use, and needs `git` on `PATH` and a scanned directory in a git repository.
  [The CI recipe](ci-recipe.md) says how to use it.
- With `--trusted-ref`, these are usage errors (exit 2): `--update-baseline`; a ref that is empty, starts with
  `-`, is over 1000 characters or has control characters; a name that more than one ref carries (give the full
  name, such as `refs/remotes/origin/main`); a name that reads as a commit id (4 to 39 hex digits, or ending
  in `-g` and at least 4 hex digits) and is also a ref; and no baseline in the ref (create it on the trusted branch and
  commit it). A full commit id and a full ref name are taken as they are.
- With `--trusted-ref`, these are refusals (exit 2), each with its remedy:
  - a symbolic link of the repository on the way to the scanned directory, to `--config`'s directory or to a
    `--rules` directory, or a link, submodule or directory in the ref where the configuration or the
    baseline is read: replace it with a regular file or directory;
  - `--config` or `--baseline` outside the repository: name a file of the repository;
  - a submodule as the scanned directory, or a repository that is a submodule of an outer one: check from
    the outer repository, or without its submodules;
  - a partial clone that lacks a file the ref is read from: fetch it with `git cat-file blob <id>`, as the
    message gives it, or clone without `--filter`;
  - a ref that cannot be resolved: fetch it (the message gives the command for a shallow clone);
  - no usable `git`, or more than 10,000 tracked files that are not read.
- An `--out` whose parent directory does not exist is exit 2, found before the scan.

## Gate baseline and check formats

Both are JSON with `schema_version` 1 (`schema/baseline.schema.json`, `schema/check.schema.json`).

- The baseline records the tool and pack versions, a digest of each rule, the state of each input with its
  gaps (query and status, and for the code and project-configuration inputs a `count`), the exposed
  schemas, the findings (id, rule id, input, severity, and whether suppressed or experimental) and `skipped`:
  the tracked files the scan takes and did not read (path and reason), `null` when they could not be listed.
  A finding's `rule_digest` is present on an entry that an incomplete scan kept, where the rule has since
  changed. A `skipped` entry with the reason `submodule`, and no other, carries `commit`.
- The check document (`check --format json`) records the result (`pass`, `fail` or `updated`), the failing
  classes, the findings by class, `trusted_commit` (null without `--trusted-ref`), `gate_changed` (each a
  change and a detail), `newly_skipped`, and `skipped_listed`, which says for the baseline and for this run
  whether the unread files were listed.
- With `--trusted-ref`, the gate change `coverage-gap-added` (detail: input, query and status) is given for a
  gap the baseline does not record, or counts fewer of, in an input it has scanned. A head that removes one
  gap and adds another of the same query and status is not seen. A baseline that counts gaps which are gone
  hides as many new ones; refresh it from a clean checkout after gaps go away. An input that is no longer
  scanned keeps its recorded gaps.

## Configuration file

`nightwell.config.json` is read by `audit`, `plan` and `check`; `snapshot` does not analyse, and `render` re-renders a saved
report without analysis. Its format is `schema/config.schema.json`, `schema_version` 1.

- Keys: `label` and `exposed_schemas` (of the forms `--label` and `--exposed-schemas` take; the file also refuses
  a key of the platform in them, which the flags do not), `format`
  (`terminal`, `json`, `markdown`, `html` or `sarif`; the form `audit` writes when `--format` is not given), `gate` (`fail_on`, a severity), `rules_off` (a list of `{ rule, reason }`), `ignore` (a list of `.gitignore` lines the code scan skips, at most 5000 of
  at most 1000 characters, without control characters) and `suppressions`. The `ignore` patterns are relative
  to the directory of the configuration file; the working directory is always scanned, even when a pattern from above names it or a directory that holds it, and only the entries below it are judged. A file that is neither at, above nor below
  the working directory applies none. A suppression is
  `{ id, reason, expires? }` for one finding id, or `{ rule, object, reason, expires? }` for a rule and an
  `object` in the report's subject shape (`kind`, `schema`, `name`, `signature`, `parent`). `reason` is
  required, one line of 1 to 500 characters. `expires` is `YYYY-MM-DD`. An id suppression covers every
  finding with that id.
- The file is strict: a key that is not listed is a schema error (exit 2). No key sets the rules directory,
  the connection, an output path or a severity. `paths` is not a key.
- Discovery: from the working directory (for `plan` and `check`, the directory named) upward, stopping at and including the first directory that holds
  `.git`, never above it. With no `.git` in any ancestor only the working directory is looked in. The
  nearest file wins. `--config <file>` names a file and turns discovery off. A link is not followed, and a
  file over 64 KiB, that is not JSON, that nests deeper than 64 levels or that fails its schema is a
  configuration error (exit 2), found before any scan.
- Precedence: a flag wins over the file for `label`, `exposed_schemas` and `format`. The report's
  `exposed_schemas.source` is `config` for a list that came from the file alone and `flag` when the flag was given.
- A rule named in `rules_off`, or in a rule-and-object suppression, that is not in the rule pack is a
  configuration error (exit 2). A rule switched off produces no findings.
- A suppression never removes a finding: the report keeps it with `suppression` (`reason`, `expires`,
  `expired`). A suppression applies through its `expires` day, compared with the current UTC day; after it the
  finding is marked `expired: true`, counts as unsuppressed and one line on standard error says so. A
  suppression that matches no finding gets one line on standard error naming its index and rule or id. Both
  lines are notes, which `--quiet` drops. A suppression of a `config.` rule is said to match no finding only
  when the project configuration was scanned, with or without a database; of the others, with no database, only
  one of a `code.` rule is. One by finding `id` is judged whenever a database was given, even when the finding
  was left out because the project configuration could not be read. No exit code changes.
- `label`, each `exposed_schemas` name and any `reason` may not hold a connection string or a key of the
  platform (the pack's `key_shapes`): that is a configuration error (exit 2), and the value is not echoed.
  A bare publishable or secret key prefix counts (`moves to sb_publishable_ keys` is refused; `a eyJ key`,
  the start of a JWT alone, is not), and so do `password =` and any URL with a user name before the host
  (`ssh://git@github.com/x`).
- When several suppressions match a finding, the first unexpired one applies, else the first match, marked
  expired. The expired note is given only when a finding is not covered by another suppression, and says
  "its finding counts again".
- The terminal summary leaves out a finding with an unexpired suppression and says how many it left out;
  the JSON report is canonical and holds all of them.
- The report carries `config`: `null` when no file applied, else `path` (relative to the working directory,
  POSIX separators), `digest` (`sha256:` and the hex digest of the file's bytes) and `rules_off` (`id` and
  `reason`).
- The exported API gains `parseConfig`, the types `Config`, `RuleSwitch`, `Suppression`, `IdSuppression`,
  `ObjectSuppression`, `AnalysisConfig`, `ConfigReport` and `FindingSuppression`, `AuditReport.config`,
  `Finding.suppression` and the `config` option of `analyze`, which takes the parsed file, its path and
  digest, and the analysis day.

## Rule packs: digest, external packs and listings

- The report's `pack` carries `digest` (`sha256:` and the hex digest over the manifest, each listed rule
  file and each inventory file, sorted by name, each part framed by its path and byte lengths) and
  `external`, a list of `{ name, version, digest }` (empty when none is loaded). Each `rules[]` entry carries
  `pack` (`built-in` or the external pack's name) and, for a rule with a self-hosted wording, `wording`
  (`hosted`, `self-hosted` or `hosted-deployment-unknown`). The terminal summary names an external pack and
  its digest.
- `--rules <dir>` (on the commands that list it above) loads one external pack: a directory with a
  `manifest.yaml` (`schema/external-pack-manifest.schema.json`, `schema_version` 1: `name`, `pack_version`,
  `pack_format_version` one this version reads (below), and `files`) and rule files in the built-in format. It
  holds detection rules only: no platform data, inventories or changelog, and a rule needs no changelog
  entry. A rule id that is built-in, retired in the built-in changelog or defined twice, the name `built-in`,
  more than 64 files, a symbolic link as the pack directory, as the manifest or a listed file, or as a
  directory on their paths (links above the pack directory are followed; links the pack never reads are not
  looked at), or a file over the size cap is a configuration error (exit 2). The external rules do not widen
  what a scan collects. `rules_off` and suppressions may name an external rule when the pack is loaded.
- A pack, built-in or external, whose `pack_format_version` is a whole number this version does not read is
  refused (exit 2) before the rest of its manifest is checked; the message names its format, the one read and
  what to do. Any other value is refused by the schema check.
- A rule may carry `self_hosted` (`tie_kind`, `message`, `sources`, optional `rationale` and `resolution`):
  its wording when the report's deployment is `self-hosted-or-local`. It never changes severity, category or
  area. With deployment `unknown` the hosted wording stays and `wording` says so.
- `rules list`, `rules explain` and `reads` write `schema_version` 1 documents with `--format json`: `rules`
  (id, title, area, category, severity, tie_kind, status, pack), `rule` (that, with the full text) and
  `relations`, `functions`, `value_functions` and `settings` for `reads`.
- The exported API: `loadRulePack` takes `{ external?: string }`; `RulePack` gains `digest` and `external`;
  `EXPOSED_SCHEMA_SOURCES` gains `config`; `RULE_WORDINGS` and the types `RuleWording`, `ExternalPackInfo`,
  `ExternalPackManifest` and `SelfHostedOverride` are new.

- Finding ids are now `nightwell-finding-v2` (rule id and the parts of the subject, or of the call, as a JSON
  array), for every input: every earlier id changes once, so id suppressions must be written again.
- A rule pack may hold `code.` and `config.` rule ids and the matcher kinds `sdk-factory`, `sdk-call` and
  `sdk-argument`. Within `schema_version` 1 the report gains the location input `code`, the subject kind
  `code-call`, the categories `client-creation` and `sdk-call`, four fact sources and `suppression.by`.
- The built-in pack holds code rules. A rule pack may use the matcher kind `imports-package` and
  `sdk-argument`'s optional `member`; within `schema_version` 1 the report gains the subject kind
  `code-import` and the category `superseded-package`, and the exported types include them.
- A rule pack may use the matcher kinds `environment-name`, `url-literal`, `request-header`, `literal-prefix`
  and `project-path`; within `schema_version` 1 the report gains the categories `environment-variable` and
  `gateway-request`, the fact source `literal` and the subject kinds `code-literal` and `environment-name`,
  and the exported types include them.
- A rule pack may use the matcher kind `declares-type`; within `schema_version` 1 the report gains the
  categories `data-access-path` and `generated-artefact` and the subject kind `source-file`, and the exported
  types include them.
- A rule pack may use the matcher kind `config-key` in `config.` rules, and the code data gains `functions` and
  `project_config`; within `schema_version` 1 the report gains the location input `project-config`, the subject
  kinds `config-key` and `edge-function`, the categories `project-config` and `edge-function`, the fact source
  `config-file` and the exposed-schema source `project-config`, and the exported types include them. A project's
  configuration file that cannot be read, is not valid UTF-8, is a link or is no regular file is a gap of the
  query `project-config` (exit 4 without `--allow-gaps`), as are more than 10,000 findings of one `config.`
  rule, of which the first in file order are kept. A rule whose only matcher kind is `project-path` now looks at
  function directories, no longer at calls in files.
- `--no-inline-suppressions` (on `audit`) ignores the inline directives of the code and says how many. Without
  it a directive with a reason suppresses the findings of the named rules on the next line; warnings about
  directives go to standard error.

A code finding can hold `reaches`, the database object its call names. The field is additive and optional,
so `schema_version` stays 1: a report without it reads as before, and ids do not change. A rule pack's digest
covers the code data, which gains `database_links`.

- The report gains `score` (`definition_version` and `areas`, one entry for each feature area with `status`,
  `gaps`, `band`, `ties` and `share`), additive and optional, so `schema_version` stays 1: a report without it
  reads as before. The score definition is `data/score/score.yaml` in the package
  (`schema/score-definition.schema.json`, `schema_version` 1); no flag or option names another. A change to what
  the score means raises `definition_version`. The score is not an effort or time estimate. The exported API
  gains `BANDS`, `AREA_SCORE_STATUSES`, `TIE_SEVERITIES`, the types `Band`, `AreaScoreStatus`, `TieSeverity`,
  `Score`, `AreaScore`, `ConfidenceTies` and `ScoreShare`, and `AuditReport.score`.
- The package holds compatibility shims in `data/shims/`, listed by `data/shims/index.yaml`
  (`schema/shim-index.schema.json`, `schema_version` 1: for each shim `id`, `version`, `title`, `stage`,
  `requires`, `variant_of`, `answers` and `objects`). A change to the behaviour of a shim's object raises
  that shim's `version`.
- `shims --out <dir>` scans as `snapshot` does, or reads a snapshot; it reads no code and no configuration
  file. `--out` names a directory: it is created (mode 700, without parents) when absent and a link or
  anything else is refused. Files have mode 600. An existing target is refused before the scan unless
  `--force` is given, and a script the run would not write is refused also then, never deleted.
  `--no-bypass-role` selects the variants for services that allow no role bypassing row security.
- The directory holds `NN-<id>.apply.sql`, `NN-<id>.remove.sql` and `index.json`
  (`schema/shim-output.schema.json`, `schema_version` 1: `tool`, `shims`, `omitted`, `coverage_complete`). It
  holds no time, so the same input gives the same bytes. `index.json` is written last: a directory without
  it holds an incomplete set, and the run is repeated with `--force`.
- Selection reads findings and recorded dependencies. A function body held as text records none, so a table
  or column that only such a body reads selects no shim and gets no column in the stand-in user table.
  Every run without `--quiet` says so on standard error. `omitted.keys` and `omitted.columns` hold names of
  the scanned database.
- Within `schema_version` 1 the report gains `Finding.shim` and `score.areas[].ties[].resolutions`
  (`shim`, `per_item`), both optional: a report without them reads and renders as before. The exported types
  include both; no function is added.
- Within `schema_version` 1 the report gains `installed_shims` and a snapshot's `comments` gain `shim`, both
  optional: a report or snapshot without them reads as before. The exported types include both, with
  `InstalledShim`, `InstalledShimState` and `INSTALLED_SHIM_STATES`. An installed shim that is a variant
  names its original in the optional `variant_of`.
- The report gains `plan` (`definition_version`, `shims_assumed`, `steps`, `options`, `unplanned`,
  `experimental`, `suppressed`), additive and optional, so `schema_version` stays 1: a report
  without it reads as before. Steps of one `layer` have no order among them. The plan's steps and
  options ship as `data/plan/steps.yaml` and `data/plan/options.yaml`
  (`schema/plan-steps.schema.json` and `schema/plan-options.schema.json`, each `schema_version` 1);
  no flag or option names another. The exported API gains the types `Plan`, `PlanStep`, `PlanAfter`,
  `PlanBecause`, `FactsTrigger`, `OptionArea`, `OptionGroup`, `OptionKind` and `OptionEntry`, and
  `AuditReport.plan`.

## Exit codes

| Code | Meaning                                                                                                               |
| ---- | --------------------------------------------------------------------------------------------------------------------- |
| 0    | The command finished, whatever the scan found; `check`: no tie that fails, or the baseline was written                |
| 1    | `check`: the result is `fail`                                                                                         |
| 2    | A usage or configuration error, including an input file that fails its schema                                         |
| 3    | A connection or runtime error, including a scan that passes its deadline                                              |
| 4    | Coverage is incomplete; `--allow-gaps` on `audit`, `plan`, `check`, `snapshot`, `shims` or `render` turns this into 0 |

When more than one applies, the order is 2, 3, 1, then 4.

## Versions

- During 0.x, a breaking change ships only in a minor version and is listed under "Breaking" in the
  release notes.
- A patch release may add rules and correct false positives or false negatives. It never changes an
  existing rule's id or severity.
- A deprecation warns on standard error for one minor version before removal.
- Rule ids are never reused. A retired or split rule names what replaces it.

## Supported runtimes

Node.js 22, 24 and 26 (22.18 or later, 24.11 or later). The binary checks the version before it does anything else.

## Scanned servers

PostgreSQL 15 and 17 are tested. PostgreSQL 14 and 16 are accepted and reported as untested.
