# Rule files

Contents (read the section the task needs): `#format`, `#loading-a-pack`, `#matching`, `#running`,
`#facts`, `#confidence-ladder`, `#skip-rules`, `#closure`, `#platform-connection`, `#platform-inventory`, `#code-scan-data`, `#code-rules`.

The constraints below are fixed (R2, R3, R4, R11). The format and the matcher vocabulary are confirmed by
the owner and defined once in `src/model/rule.ts`; `schema/rule-file.schema.json` and
`schema/pack-manifest.schema.json` are generated from it by `npm run schemas`. The loader
(`src/engine/pack.ts`), the YAML reader (`src/engine/yaml.ts`), the matching (`src/engine/match.ts`) and
the run (`src/engine/run.ts`), with fact extraction and the closure, are in `src/engine/`; the schema interpreter is `src/model/validate.ts`. The built-in pack is
`packs/`.

- The built-in pack's rule files are under `packs/database/`, `packs/code/` and `packs/config/`, one file per
  family.
- Rules are data in the pack, never code. The pack is one manifest with one version, split into files by
  family.
- The engine offers a closed set of generic matcher kinds. A new kind is an ask-first item.
- Rules combine matchers with all / any / not only, and match by exact value, prefix or simple glob —
  never a free regular expression.
- Every rule cites at least one accepted source with the date read, records facts and copies no source
  text.
- Every rule fires on the fixture, and the fixture's manifest lists the exact rule ids expected on each
  entry.
- Rule text states what an object depends on and where that is defined, never a judgement.
- Rule ids are never reused; a retired or split rule names what replaces it (see `docs/stability.md`).

## Format

- A rule file has `schema_version: 1`, a `family` and `rules`. A rule has `id`, `title`, `area`,
  `category`, `severity`, `tie_kind`, `status` (`experimental`, `stable`, `deprecated`), `since` (the
  pack version the rule arrived in, three numbers, a version of the changelog), `verified`, `component` (`name`, `licence`), `rationale`, `resolution`, `message`, `sources` (url and
  date read), an optional `confidence`, an optional `applies_when` and `match`.
- An optional `self_hosted` (`tie_kind`, `message`, `sources`, optional `rationale`, `resolution`) replaces the
  tie kind and wording when the report's deployment is `self-hosted-or-local`; never severity, category or
  area. `tie_kind` is null exactly when the severity is `portable`; the sources and wording follow the
  rule's own checks. An `unknown` deployment keeps the hosted wording.
- A component's `licence` is read from the project's LICENSE file: its SPDX id, or `PostgreSQL (by text)`
  when the file holds the PostgreSQL licence text and names no id.
- A rule id matches `RULE_ID_PATTERN` (`db.`, `code.` or `config.`, then `<family>.<name>`, lower case). The family part is a short
  family name and need not equal the file's family: the `extensions` family holds `db.ext.*` rules and the
  `webhooks` family `db.webhook.*` rules. `tie_kind` is null exactly when
  the severity is `portable`.
- `match` and `applies_when` are matchers: `all`, `any` and `not` over the kinds `subject-kind`,
  `in-schema`, `calls-routine`, `references-relation`, `references-type`, `names-role`, `reads-setting`,
  `role-setting`, `extension`, `publication-member`, `privilege` and `exposed-schema`. `applies_when`
  uses the same kinds over database-wide facts.
- A `code.` rule tests one call the code scan followed, or one import of a package, with `all`, `any`, `not`
  and these kinds: `imports-package` (a value matched against the package of an import; type-only imports
  included),
  `sdk-factory` (`package` and `name`, each a value; a call that makes a client), `sdk-call` (a member path such
  as `auth.signInWithOAuth`, exact and whole; a part `*`, never the first, stands for one or more members) and
  `sdk-argument` (a `position` from 1 or an option `key`, with a `value` or `present: true`, on any called
  member of the call, or with `member` only on the chain segment of that name). It looks only at members that no
  earlier call the same rule matched carries: after `const q = db.from("a").select("id, b(c)"); q.eq("x", 1);`
  the select string is matched on the first statement alone. Inside a `not`, arguments are read over the
  whole chain. A call is the longest chain written, so `from.select` does not match
  `from.select.eq`; a rule that means both lists both.
  A `code.` rule may instead test an environment name, with `environment-name` (a value), or a literal, with
  `url-literal` (`host`, a glob, and/or `path`, which matches itself and anything after a `/`, `?` or `#`),
  `request-header` (`name`, `url`: a call to such a URL whose `headers` option holds the name) or
  `literal-prefix` (a string). `project-path` (a value) tests the file's path, relative to the scanned directory.
  `declares-type` (a value) tests the name of a type that a file declares and exports itself.
- A `code.` rule whose kinds are all `project-path` tests the directory of an edge function instead of a file:
  a direct child, holding an accepted source file in or below it, of a directory named by the code data's
  `functions.parent`, at any depth. Its glob's `*` crosses slashes, so the data says which directories are asked.
- A `config.` rule tests the keys of a project configuration file with `all`, `any`, `not` and `config-key`: a
  dotted path where `*` stands for exactly one key, or `{ path, switch }`, where `switch` names a key of the
  matched table: `false` is no match, `true` a match, absent or not a boolean a match capped at `probable`.
- The loader refuses a rule whose matchers belong to another input than its id, `config-key` outside `config.`, and `applies_when` or `self_hosted` outside `db.`.
- A value is `exact`, `prefix` or `glob`, each one string or a list of strings.
- `confidence` (`certain`, `probable`, `possible`) is the most a finding of the rule may have; it is
  additive within `schema_version` 1. See `#confidence-ladder`.
- The pack manifest has `schema_version: 1`, `pack_version`, `pack_format_version`,
  `verified_against` (`cli`, `images`, `sdk`), `platform` (`connection`, `managed_schemas`,
  `tooling_schemas`, `signature`, `exposed_schemas_default`, `exposed_schemas_setting`,
  `hosted_reference`), `files` and a `changelog` of versions, each with the rule ids added and the
  rules retired with what replaces them.
- The formats the engine reads are `PACK_FORMAT_VERSIONS` (`src/model/rule.ts`). A manifest, built-in or
  external, with another whole number is refused before its schema is checked.
- `platform.hosted_reference` (`HOSTED_REFERENCE_PATTERN`, defined once in `src/model/rule.ts`) is
  required: the literal `none` when no rule of the pack has been checked against a snapshot of a
  hosted project (rules are proven on local boots only), else the date (`YYYY-MM-DD`) such a
  snapshot was taken. It was added without a `pack_format_version` bump, as `signature` and
  `tooling_schemas` were: the format is unreleased. The report's `platform.hosted_reference` copies
  it and the terminal summary states it once.

The role spec of every `privilege` matcher is `exact`, because the collector asks about those roles by
name. `collectorInputs` (`src/engine/pack.ts`) derives what the collector needs from a pack: the exact and
prefix values of every `reads-setting` matcher (the strings it keeps), the roles of every `privilege`
matcher, and the exposed-schema setting, whose value it keeps when it holds only identifier characters,
commas and spaces.
`leaves` and `listOf` (`src/engine/pack.ts`) walk a matcher's leaves and read a value or a list as a list; the
pseudonymizer reads the pack's values through them.

## Code scan data

`packs/code.yaml` (`CodePack` in `src/model/rule.ts`, `schema/code-pack.schema.json`) holds what the code
scan knows by name: `ignore`, `.gitignore` patterns skipped in every project; `sdk_packages`, the JavaScript
packages listed per unit; `module_urls` (`host`, `path`), the `https` URL prefixes after which a specifier names a
package; and `other_sdks` (`language`, `manifests`, `packages`), whose declaration is an
`unsupported-language` gap. For following clients it holds `factories` (`package`, `name`, and `client_in`
where the client is a property of what is returned), `client_types`, `accessors` (`module` with `global` or
`member`, and `gives`: `client` or `nothing`; counted only in a unit that declares the module),
`target_methods` (the member paths whose first argument names a project object) and `receiver_names` (globs for `possible`), each
entry under a comment citing its source. `loadCodePack` (`src/engine/pack.ts`) reads it from the built-in pack only, and it
is part of the pack's digest.

`functions` holds `parent`, the directory whose direct children are edge functions, and `entries`, the file names
a finding points at when the function's directory holds one (else its first source file). `project_config` holds
the configuration's `directory` and `files` (`name`, `format`: `json`, `jsonc` or `toml`), `exposed_schemas` (the
key path of the Data API's schema list) and `hooks` (`path`, `uri_prefix` of a Postgres hook, and `rule`, the
database rule whose finding an enabled hook raises).

`database_links` says which calls name an object of the database: `default_schema`; `schema_member`, whose
first argument names a schema; `relations` and `functions`, member paths (`*` as in `sdk-call`) whose last
member takes the name first; `buckets`, the member under which the `target_methods` take a bucket's id;
`listeners` (`paths`, `event`, `schema_key`, `table_key`), for a listener that names a relation by two
properties of its second argument; and `client_schema_options`, the properties of a factory's argument that
may change the default schema. The strings are capped like the neighbouring ones.

## Code rules

`joinCode` (`src/engine/code.ts`) runs each `code.` rule over the calls and factory calls of the scan, one
finding per rule and call, and over the imports for a rule with `imports-package`: one finding per import,
with no symbol, the package as its call, `certain` (capped by the rule's) and the fact source `data-flow`.
Such a rule looks at calls only if it also has an `sdk-` kind. A rule with `sdk-factory` and no `sdk-call` looks at factory calls only, one with
`sdk-call` and no `sdk-factory` at the others only, any other rule at both. The subject is the call, the
confidence is the call's, capped by the rule's, and `{matched}` is the normalised call. `rules_off` and
suppressions of the configuration apply as for the database.

A rule with `declares-type` looks at files alone, so `all` of two such leaves means that one file declares
both: one finding per file, with the subject kind `source-file`, no symbol, the line of the first
declaration a leaf takes, and as its call and `{matched}` the rule's own values that took one, sorted
(R9); a rule that holds with no value taking one, as under `not` alone, finds nothing. A declaration is a
top-level `type` or `interface` exported where it stands or by an `export { }` clause without a source;
a re-export, an imported name, a namespace member, `declare global` and `declare module` are none. The
parse worker keeps, per pattern, the first declaration it takes. The confidence is `certain`, capped by the
rule's, and the fact source `data-flow`. A rule with `declares-type` in an `any` beside another kind of site
(a call, an import, a literal, an environment name) looks at files alone.

`joinCode` runs each `config.` rule over the key paths of each configuration file read, one finding per rule and
shown key: input `project-config`, `certain` unless a `switch` or the rule caps it, fact source `config-file`,
subject kind `config-key` with the file as parent. A key a `*` stands for is shown only when it is one plain word
that `mayBeShown` passes, else as `?`, and keys then equal are one finding. No value of the file is shown (R9),
with one exception: the names of the Data API schema list are shown as the exposed schemas when every one of them
may be shown. A rule makes at most 10,000 findings over all files (`findings.md#the-code-scan`).

When exactly one configuration file was read, its values serve the analysis (`projectFacts`,
`src/engine/project-config.ts`; `analyzeWith`, which is not exported): the schema list, when every entry is a
string that may be shown and holds no `env(` reference, and each hook with `enabled` true and a URI of the data's
prefix, which raises that rule's finding on exactly the named schema and function to `certain`.

`check-rules` holds the code rules to the fixture's own code, scanned offline (`loadCodeFindings`,
`scripts/lib/variants.ts`). A manifest entry's `location` names a `file`, a `symbol` (the enclosing symbol, null at
module level) and, where entries share both, the normalised `call`. A portable finding with no symbol also counts
for a `control` entry of its file that expects its rule, whatever the entry's symbol. An entry proven by a coverage gap and
not by a finding has `expected_gap` (`query`, `status`, `file`).

A rule with `environment-name` looks at environment names alone (read in code, or set in `.env` and `.env.*`
files), and one with a literal kind at literals alone. A literal's confidence is `probable` for a path alone
and `certain` for a host, a prefix or a header; the strongest leaf that holds gives the confidence and the
matched pattern, so each rule reports a literal once. `literalPatterns` (`src/engine/code.ts`) collects what
the rules look for and hands it to the parse worker, which returns the pattern and the place, never the
literal (R9).

An inline directive (`nightwell-ignore-next-line <rule ids, by commas> -- <reason>`) suppresses the findings
of those rules on the next line. A directive with no reason that passes `REASON_PATTERN` and may be shown
(`mayBeShown`: no connection string, no key of the pack's `key_shapes`), or that holds no
rule id or one the pack does not have, suppresses nothing and is warned about with its file and line, as is one
that matches no finding. A refused reason therefore means the directive suppresses nothing: a bare
publishable or secret key prefix counts (`moves to sb_publishable_ keys` is refused; `a eyJ key`, the start
of a JWT alone, is not), and so do `password =` and any URL with a user name before the host
(`ssh://git@github.com/x`). A suppression of the configuration that applies wins. `--no-inline-suppressions`
ignores every directive and says how many.

## Loading a pack

`platform.signature` (`schemas`, `roles`) names the schemas and roles whose presence marks a Supabase
database; each entry cites an accepted source (held by `check-rules`) in a comment like its neighbours.

`loadRulePack(dir?)` reads the manifest of the pack directory (the built-in one is `packs/manifest.yaml`), validates it against `pack-manifest`, then reads each listed
file and validates it against `rule-file`; a document is checked by `validate` (`src/model/validate.ts`),
which interprets only the keywords the generated schemas use and fails on any other. YAML is read by
`parseYaml`: at most 256 KiB, the 1.2 core schema, no alias, no custom tag, unique keys, at most 32 levels
of nesting. A file path is relative, has no `..`, ends in `.yaml`, and no part of it is a symbolic link;
the file is a regular file under 256 KiB. The score definition is read through the same functions
(`score.md`). Every failure is an `InputFormatError` that names the file (and
the rule id) and never quotes the file's text.

Checks beyond the schemas, each naming the file and the rule id:

- rule ids are unique across the pack;
- each rule id is in exactly one `added` list of the changelog, and no retired id is used;
- `since` is a version of the changelog and not later than `pack_version` (compared as three numbers);
- `applies_when` uses no `subject-kind` and no `exposed-schema`;
- a matcher nests at most 8 deep, a leaf counting 1;
- `message` uses only the placeholders `{subject}`, `{matched}` and `{schema}` (`MESSAGE_PLACEHOLDERS`
  in `src/engine/pack.ts`).

The accepted-host check (R3) belongs to `check-rules`, not the loader. Rules are returned sorted by id.

## External pack and digest

`loadRulePack({ external })` also reads one directory by `external-pack-manifest` (`name`, `pack_version`,
`pack_format_version`, `files`; no platform, inventory or changelog) with the same rule files, at most 64,
read without links and under the size cap. Its ids may not be built-in, retired in the built-in changelog or
repeated, and it needs no changelog entry; it never widens `collectorInputs`. Both packs carry a `digest`
(`packDigest`) over the manifest and each file's bytes, framed by path and length.

## Matching

`evaluate(matcher, { subject, facts, exposed })` gives a match (`confidence`, `target`, `evidence`) or
null.

- A value is `exact` (equality), `prefix` (`startsWith`) or `glob` (`*` is any run of characters, `?` is
  one character, nothing else is special; no regular expression is built). A list matches when any entry
  does.
- A fact-kind matcher matches the facts of that kind whose value matches, and takes the strongest:
  confidence (`certain`, `probable`, `possible`), then `static` before `dynamic`, then source
  (`catalog-dependency`, `token-stream`, `transitive`); a full tie keeps the first. Its evidence is that
  fact.
- `privilege` matches a privilege fact `role:PRIVILEGE` when the role matches the value and the
  privilege is in the list.
- `subject-kind` matches when the subject's kind is listed, and `exposed-schema: b` when the exposed
  flag equals `b`. Both are certain and static and carry no evidence.
- `all` matches when every child does. Its confidence is the weakest of its children, its target is
  `dynamic` if any child's is (else `unknown` if any is), and its evidence is that of the child that set
  the weakest confidence, the first one with evidence when several tie. `any` is its strongest matching
  child. `not` matches when the child does not, certain and static, with no evidence.

## Running

`runRules(pack, facts)` runs each rule whose `applies_when` (if any) matches the database-wide facts over
every subject, giving one finding per rule and subject, then adds the closure. `evidence.matched` is the
matched fact's value, or the subject's qualified name when the match has no evidence; a match without
evidence reports the fact source `catalog-dependency`. A derived finding has fact source `transitive`,
the path, the origin's matched value and a fixed message that is not the rule's:
`{subject} reaches {matched} through {path}.`, the path being the display names from the first callee down, joined with `→`. In a message, `{subject}` is the subject's display name
(`subjectDisplay`, see `findings.md`), `{matched}` the matched value (a privilege fact `role:PRIVILEGE`
shows as its role; the evidence keeps the whole value) and `{schema}` the subject's schema, empty when it
has none; the text is not encoded there, the renderers encode it. Findings are sorted by area, rule id, then id. Deprecated rules still run.

The score is computed after the rules: `analyzeWith` takes the shares from the facts, and `scannedReport`
scores again once the code findings are joined, carrying the shares over (`score.md`). The plan is computed after
the score, from the findings, the rules and the `facts` triggers taken from the snapshot (`plan.md`).

After suppressions, `analyze` sets `shim` on each database finding whose rule a shipped shim answers
(`shims.md`, which also lists the exceptions); no rule file names a shim.

## Facts

`extractFacts` (`src/engine/facts.ts`) turns a catalog snapshot into a `FactBase`: per subject a list of
facts (`kind`, `value`, `source`, `confidence`, `target`), an `exposed` flag, the database-wide
facts and the call edges. A fact kind is a matcher kind that tests a value. Values are `schema.name`;
an unquoted identifier is lower case, a quoted one keeps its case and loses its quotes.

| Subject                                       | Facts                                                                                                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| policy                                        | `in-schema`, `references-relation` (its table), `names-role` (each role but `public`), expressions of `using` and `with_check`                                                                      |
| column-default, column                        | expressions of the default or the generation; a column also `references-type` for a schema-qualified type                                                                                           |
| constraint                                    | `in-schema`, `references-relation` for a foreign key, expressions of the definition                                                                                                                 |
| trigger                                       | `in-schema`, `references-relation` (its table), `calls-routine` (its function), expressions of the definition                                                                                       |
| table, view, materialized-view, foreign-table | `in-schema`, `privilege` as `role:PRIVILEGE`, `exposed` by schema; a view also expressions of its definition                                                                                        |
| function                                      | `in-schema`, `privilege` (`role:EXECUTE`), `exposed` by schema, expressions of the body                                                                                                             |
| grant, default-privilege                      | `names-role` (the grantee), `in-schema` (the object's schema, when there is one); a grant also `privilege` as `grantee:PRIVILEGE`                                                                   |
| cron-job                                      | every expression fact of the command's token stream (`calls-routine`, `references-relation`, ...; `probable`, `token-stream`); a DO block's dollar-quoted body is opaque, so its calls are not seen |
| vault-secret, queue, bucket                   | none; the subject alone is matched (a bucket is named by its name, else its id)                                                                                                                     |
| foreign-server, user-mapping                  | `extension` (the handler's extension, when there is one); `names-role` (the mapping's role; its parent)                                                                                             |
| security-label                                | `extension` (the provider, only when installed), `in-schema`; named by the label's object name                                                                                                      |
| role-setting, extension, publication-table    | `role-setting` and `names-role`; `extension` and `in-schema`; `publication-member` and `references-relation`                                                                                        |

A relation or function `privilege` fact is given only when the role also holds `USAGE` on the object's
schema (the snapshot's `privileges` rows with `on` `schema`): without it the object cannot be reached.
Subjects of one identity (kind, schema, name, signature, parent) are one subject whatever the number of
sources, such as a grant from two grantors: their facts are united.

Facts come from three places. A fact the catalog states outright (a field, a privilege row, a recorded
dependency) has source `catalog-dependency`. A name found in a token stream has source `token-stream`.
`transitive` is only given by the closure. A fact is unique per kind, value and source; the same fact
from two sources is kept twice so the strongest can be named.

Expressions are read from tokens: `a.b(` is `calls-routine`, `a.b` otherwise `references-relation`
(a name after `into`, `references` or `table` is a relation even before a column list), and
`current_setting(` with a kept string is `reads-setting`. Keywords count as names in a name position.
Redacted strings, numbers and comments give nothing. A bare name followed by `(` in a routine body
is a `calls-routine` candidate in each schema of the routine's `search_path`, and gives nothing when
the routine sets none.

## Confidence ladder

| Confidence | Where it comes from                                                                      |
| ---------- | ---------------------------------------------------------------------------------------- |
| `certain`  | The catalog, and deparsed expressions (policies, defaults, constraints, views, triggers) |
| `probable` | A stored routine body, which is text the engine reads but the catalog did not resolve    |
| `possible` | Dynamic SQL (target `dynamic`), and a bare name resolved through a `search_path`         |

For code, `certain` is a client that data flow reaches from a factory, `probable` a type annotation or a
framework's accessor, and `possible` a name and call shape alone.

A rule's own `confidence` caps this: a finding has the lower of the match's confidence and the rule's, so
it never raises a weaker match. A rule uses it where the database alone does not show the tie.

## Skip rules

A subject is a user object. Skipped always: anything in `pg_catalog` or `information_schema`, and an
object whose `extension` is set (the `extension` subject itself stays; so does a grant on an
extension-owned relation, sequence or routine). A grant whose grantee is the object's owner is skipped
too (owner privileges are implicit); so is a grant on a relation or routine that is missing from a `relations` or `routines` read that is not complete (its owner and extension are unknown). Policies and triggers on a table of a managed schema (users add
them) and `extension` subjects, wherever the extension is installed, `pg_catalog` included, are kept.

The `table-trigger` rules (families `auth`, `storage`, `realtime`) match a kept trigger by its table's schema.
A trigger that calls a function of that same schema, as its trigger function or in its WHEN condition, is not
matched, so a user's trigger of that shape is not reported. Triggers on extension tables (`cron`, `pgsodium`) are not covered.

What the pack's `platform.managed_schemas` skip depends on the platform inventory selected for the scan
(`#platform-inventory`):

- **No inventory selected** (the database is not Supabase, its deployment is `unknown`, or the pack has
  no inventory): every relation, routine, grant and default privilege in a managed schema is skipped, and
  database-level grants are kept.
- **An inventory selected:** such an object is skipped only if its identity (`subjectKey` of the
  subject the engine builds, the same key the inventory was written with) is in the inventory's
  `objects` or its schema is a tooling schema; otherwise it is an ordinary subject, and so are the
  columns of a relation admitted this way. A database-level grant is skipped if its (grantee,
  privilege) is in `database_grants`. An object whose schema is in `platform.tooling_schemas` is
  skipped whatever the inventory lists, and is never admitted (`#platform-inventory` explains the
  field).
- **The inventory `differs`:** every finding whose subject was admitted only because the inventory does
  not list it is capped at `probable`, by the same `capped()` of `src/engine/run.ts` that applies a
  rule's own ceiling. A finding that reaches such a subject through the call closure carries the cap.

## Closure

`propagate` (`src/engine/closure.ts`) takes direct findings and the call edges. Only a tie that is
carried by a call spreads: the origins are the direct findings, on a function, of a rule whose category
is in `PROPAGATING_CATEGORIES` (`src/model/enumerations.ts`: `function-call`, `outbound-request`,
`object-reference`). A finding of any other category (`api-exposure`, `role-reference`, `role-setting`,
`extension`, `publication`, `policy-on-platform-table`) states a fact about its own subject and never
propagates. Every caller that reaches an origin, through any chain, gets a derived finding with source
`transitive`. A call edge names a function by schema and name, so overloads are not told apart. The path
runs from the caller down to the tied function, each step as its display name. The confidence is the weakest along the chain and the
target is `dynamic` when the origin or any edge is. One derived finding is kept per rule and caller:
the strongest, then the shortest path, then the smaller path. A caller that has its own direct finding
for the rule gets none. Cycles end. The closure stops at a cap of derived findings (100 000) and reports
`capped`.

## Platform connection

The manifest's `platform.connection` holds what the library needs to explain a failed connection. The
connection code (`src/collect/connection.ts`) names no platform; each field is data:

- `password_placeholders`: passwords that are a template, not a password. A connection string holding one
  is refused as a configuration error before any connection.
- `platform_hosts`: host globs of the hosted platform. `verify: false` (`--tls-no-verify`) is refused
  for a host that matches, before any connection.
- A snapshot's header `platform_host` is true when the connection host matched `platform_hosts` (the same
  matcher as the TLS refusal, `hostMatches` in `src/collect/connection.ts`); no host is stored.
- `hints`: each has `failure` (a connection failure class), `hosts` (globs), an optional
  `user_not_matching` (a glob; the hint applies only when the user does not match it) and `message`.
  The first hint whose failure, host and user all fit is appended to the fixed sentence of the failure.
  Hosts are compared in lower case, without a final dot.

## Platform inventory

One file per manifest image in `verified_against.images`: `packs/inventory/<image tag>.json`, named by
`inventoryFileName` (the repository and tag with `/` and `:` as `-`, no digest; the image
`supabase/postgres:17.12.0.002` is the file for `supabase-postgres-17.12.0.002`). The manifest lists
the PostgreSQL 17 image and the PostgreSQL 15 image (`supabase-postgres-15.20.0.004`), each with its
own file.
It has `inventory_format_version: 1`, its own schema (`schema/inventory.schema.json`, from
`src/model/inventory.ts`) and is generated, never edited, by `npm run inventory:fixture`
(`-- --pg 15` for PostgreSQL 15; `scripts/dev/inventory-fixture.ts`): the pinned image boots on a
temporary stack with no migrations and no seed, is scanned as `postgres`, and `deriveInventory`
(`src/engine/inventory.ts`) writes:

- `image` (the manifest's reference) and `fingerprint`: the server version number, the
  extensions as a sorted list of `{name, version}`, the newest `auth.schema_migrations.version`
  (`auth_migration`) and the newest `storage.migrations.name` (`storage_migration`), each null when absent.
- `objects`: the subject identities (`Subject`; `subjectKey` is the comparison key) of every relation,
  routine, grant and default privilege in the managed schemas, sorted; `database_grants`: the
  database-level grants (`grantee`, `privilege`) to any role, sorted.

`loadInventories(dir?)` (`src/engine/pack.ts`) reads and validates the folder (at most 4 MiB a file);
`tests/engine/pack.test.ts` holds every verified image to a file and every file to a verified image.
`RulePack.inventories` holds the built-in files: `loadRulePack(dir)` reads inventories only from the
built-in `packs/inventory/`, never from `dir`, so an external pack carries detection rules only and
cannot change what is skipped as platform (R10).

`platform.tooling_schemas` in the manifest names the managed schemas whose objects are the
platform's even when the inventory lacks them, because a tool creates them after the image boots
(the CLI creates `supabase_migrations` and its tables). Each entry must also be in
`managed_schemas`; the pack load rejects a manifest where it is not. Like the inventories, the list
comes only from the built-in manifest: `loadRulePack(dir)` replaces a supplied manifest's list with
the built-in one, kept to the schemas the supplied pack also manages, so a supplied pack cannot
change what is skipped as platform (R10). `extractFacts` (`src/engine/facts.ts`) checks it in
`isPlatformObject`, the one place that admits an object; constraints and publication members follow
their table.

### Selection and comparison

`detectPlatform` (`src/engine/platform.ts`) is a pure function of the snapshot, the manifest and the
inventories. The report's `platform` holds its result, and is `null` when no database was given:

- `deployment`: `not-supabase` when no signature schema and no signature role is present; `unknown` when
  only some are, or when the `schemas` or `roles` query has a coverage gap; otherwise Supabase: `hosted`
  when the snapshot header's `platform_host` is true, else `self-hosted-or-local`.
- `basis` (`DEPLOYMENT_BASES`): `signature-schemas` and `signature-roles` always; `platform-host` when it
  made the deployment hosted; `auth-migration-unread` or `storage-migration-unread` when that migration
  value is null because its query has a coverage gap.
- `hosted_reference`: the manifest's value, unchanged.
- `inventory` (`INVENTORY_STATES`): `none` unless the deployment is `hosted` or `self-hosted-or-local` and
  the pack has an inventory. The inventory of the server's major version (`server_version_num` / 10000) is
  used, else the one of the nearest major (the newer on a tie); of several of one major, the one that
  matches, else the last by file name. `matched` when the fingerprint compares equal on every part read
  and the major is the same; any other result is `differs`.
- An `extensions` read that is not complete gives inventory state `none`: no inventory is applied.
- The fingerprint compares the server version number, the extensions the inventory lists (each must be
  installed at the same version; an extension the project installed is not compared) and each migration
  value. A migration whose query has a coverage gap is not compared and is named in `basis`; one whose
  query was complete is compared, so an empty value differs from a listed one.
