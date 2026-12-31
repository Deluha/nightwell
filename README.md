# Nightwell

Nightwell audits a Supabase project and reports its ties to the Supabase platform: what in the database,
the project configuration and the JavaScript or TypeScript code depends on Supabase, what the tool could
not see, and a plan for moving to plain PostgreSQL.

> **Status: in development.** No release exists yet. This build scans a database and reports its ties
> (`audit`, `plan`, `snapshot`, `render`, `check`, `shims`, `rules`, `reads`), and it reads and parses the JavaScript and TypeScript of the working
> directory, follows its client calls, reads the project configuration (`supabase/config.toml`, `config.json` or
> `config.jsonc`) and reports the ties of both. `plan` orders the work those ties call for. The first release is planned in [ROADMAP.md](ROADMAP.md), and
> [RELEASE_NOTES.md](RELEASE_NOTES.md) records what has been built so far.

## What it is

- A command-line tool and a typed library, distributed through npm, for Node.js 22, 24 and 26 (22.18 or later, 24.11 or later).
- **Read-only.** Nightwell never writes to the project it scans and never migrates data. It emits files;
  you apply them.
- **Destination-neutral.** It recommends, ranks and defaults to no destination. Stock PostgreSQL is the
  yardstick for "portable", not a recommendation.
- **Factual.** A tie is a dependency, not a defect. Every detection rule is written from public sources,
  cites them, and is proven against the demo project in this repository.

## Shims and what is proven about them

`nightwell shims` writes SQL that stands in for parts of the platform, so that existing SQL stays valid on
stock PostgreSQL. You read and apply it. The claim tested against the demo project covers policies on user
tables outside managed schemas: with the shims applied, one table of read and write cases decides the same on
the demo project and on stock PostgreSQL 17.

Its limits: one demo project, one PostgreSQL major, and nothing about managed schemas, platform services or
function bodies. A table that does not load on the target has no policy to compare, and a write that fires a
trigger which needs a platform function fails there. A plpgsql body that reads `auth.users` loads and fails
when called, with no finding. A policy that needs `storage.buckets` fails to load, and its finding does not
name that table.

The same test checks that what fails to load is what the report says no shim covers, or depends on it; the
platform's own default privileges, which Nightwell does not report, also fail there. With `--no-bypass-role`,
the per-table policy script warns about a table that does not exist and leaves it closed to `service_role`;
apply it again once the table exists. A partition's own row security gets no such policy.

## Report forms

`audit` writes the report as a terminal summary, JSON, Markdown, one self-contained HTML page or SARIF 2.1.0,
chosen with `--format`; `render` writes a saved JSON report in any of these forms without scanning again.

```sh
nightwell audit --db env:NIGHTWELL_DATABASE_URL --format html --out report.html
nightwell audit --db env:NIGHTWELL_DATABASE_URL --format markdown --out report.md
nightwell audit --db env:NIGHTWELL_DATABASE_URL --format json --out report.json
nightwell render report.json --format html --out report-again.html
```

The report describes your project's structure in every form: **treat it as confidential.** The HTML page
loads nothing from the network. Markdown lists the first 20 subjects of each rule unless `--verbose` is
given. JSON is the form for programs; the text and layout of the other forms may change in any release.

### SARIF and annotations

`check --format` takes exactly one form: `terminal`, `json`, `sarif` or `annotations`. For the log and a file,
run it twice:

```sh
nightwell check --format annotations
nightwell check --format sarif --out nightwell.sarif
```

- **Run the scan from the repository's root.** File addresses are relative to the scanned directory, so a
  code host matches them to its files only when that directory is the root.
- SARIF lists ties. A tie is a dependency, not a defect, so no result has the level `error`: `needs-redesign`
  is `warning` and `needs-replacement` is `note`. Portable findings are counted in a notification; `check`
  lists them, as `note`, when its threshold is `portable`.
- What the terminal lists apart and outside its totals (experimental rules and possible code findings) is in
  SARIF with `kind: "review"` and `level: "none"`.
- A database finding, and a file whose path cannot be given relative to the root, has a logical location
  only. The code host does not show such a result on a file.
- A configuration finding records no line; SARIF names line 1.
- A run holds at most 5,000 results (new ones, then the harder ties, stay); the number left out is in a
  notification and on standard error.
- `check` sets `baselineState` on each result. Changes to what decides the gate and newly skipped files are
  not results; `annotations`, `json` and the terminal form show them.
- Not verified from the code host's documentation (read 2026-12-29): how it treats `baselineState`,
  `suppressions` and notifications.
- Annotations are workflow commands, one for each thing that fails the gate, at most 50, then a line that
  counts them.

![The top of the HTML report of the demo project: the title and rule pack version, links to the
report's sections, and a summary that says which inputs were scanned, warns about the connecting role's
rights and counts the ties by tie kind.](docs/images/report.png)

## The lock-in gate

`nightwell check` compares a scan with a committed baseline and fails when a tie appears that the baseline
does not record. It guards against drift, not against obfuscated code. [The CI recipe](docs/ci-recipe.md)
runs it on pull requests.

## What it is not

- **Not a security or performance linter.** Supabase's own advisors do that job.
- **Not a migration tool.** It moves no data and applies nothing; Supabase's and PostgreSQL's dump
  tooling do that job.
- **Not affiliated with Supabase.** Nightwell is an independent project. It is not affiliated with,
  endorsed by or sponsored by Supabase. "Supabase" is a trademark of its owner and is used here only to
  describe what the tool examines.

## Privacy

- No telemetry. Nightwell never checks for updates and never downloads rules.
- No network access other than the database connection you give it.
- Reports and catalog snapshots describe your project's structure. They are redacted by default, but
  treat them as confidential and do not attach them to a public issue. `nightwell snapshot --pseudonymize` also replaces the names of your
  own objects with irreversible pseudonyms (see `docs/stability.md`).

## Cost on the scanned database

- A scan runs one read-only transaction, bounded by a deadline of 120 seconds by default.
- It takes access-share locks on the relations it reads, so a schema change on them waits until the scan
  ends, at most the deadline. While that schema change waits, other sessions' queries on the same relation
  wait behind it.
- A lock the scan cannot get within 1 second becomes a named `lock-timeout` gap in the coverage of the
  snapshot, not a wait.
- The open transaction holds back vacuum's cleanup of dead rows for the length of the scan.
- Run it off-peak, or against a read replica, to keep the scan away from the primary's workload. On a
  replica, a conflict with recovery can cancel the scan's statements
  ([Hot Standby](https://www.postgresql.org/docs/current/hot-standby.html#HOT-STANDBY-CONFLICT)).

## Known limits of the code scan

The scan reads the source without running it, so it can miss a call or be unsure of one.

- A client made through another package, or held in a state hook or a context, is matched by name only
  (`possible`) or not at all.
- Clients are not followed through arrays (array patterns included), maps, rest parameters, generator
  returns, enums, loop or catch bindings, `this` used as a value, `super`, method names computed from
  anything but a literal, tag functions of templates or writes to properties of other objects. The
  expressions in a component's template are not read.
- What a class gains from an interface of the same name is seen on a value annotated with that type, but
  not through `new`, `this` or a static factory.
- The later call of a bound method is not seen: after `const from = supabase.from.bind(supabase)`,
  `from("a")` is no finding.
- Types are not followed through local namespaces, qualified names of an import, ambient globals, other
  wrappers, or call, index and constructor signatures.
- The `references` of a TypeScript configuration, generated configuration that is not in the project or
  is ignored (such as under `.nuxt/`), URL specifiers other than those of `esm.sh` and `cdn.skypack.dev`, or
  with a build or registry prefix before the name (such as `v135/`),
  the `imports` of a `package.json` (such as `#db`), Nuxt's `#imports` and aliases or source directories
  set in a framework's configuration are not read.
- Of what Nuxt imports by itself, a named export of a file directly in `composables/` or `app/composables/`
  is followed; a default export, a file in a subdirectory or a name that two such files export (a barrel
  file included) is not. Files under `server/` get none. What `utils/` and `app/utils/` give is not
  followed.
- A channel or bucket handle on which no operation is called is not reported.
- A file over 2 MiB, or a lockfile over 16 MiB or 500,000 entries, is not read, which is reported as a
  coverage gap. Lockfiles are read before the source and count toward the 512 MiB a scan reads in total.
- PostgreSQL drivers are the packages the rule names, by their registry names: an import through a
  `deno.land/x/` URL is not seen, and an import does not show which database is used. Generated types are
  known by their shape alone, `Database` and `Json` declared and exported by one file, so types written by
  hand in that shape are reported, and generated types split over files or edited out of it are not.
- A name shared by two script blocks of one component is not linked, and a very long chain of parameters or a
  very large project reaches a limit, which is reported as a coverage gap.
- At most 5,000,000 entries of a project are kept (syntax nodes, imports, exports, `export *`, exported types,
  ignore directives, literals, environment names and declared types) and at most 10,000,000 members of the lists
  within them (such as object members, union values and call arguments). Past either, the files that import a client
  factory or client type are kept first, then the files that import those directly, then the rest, each in path
  order; every file left out is counted in a coverage gap. A client used with no import of its own, such as an
  auto-import, is in the last group.
- At most 10,000,000 values are followed in a project; past that, the files at which more are met are coverage
  gaps.
- An import specifier or imported name over 200 characters is not followed and is a coverage gap on its file.
  The query and fragment of an `https` or `http` URL that long are not counted, unless an import map that
  applies to the file has a key that is that URL, with or without a query or fragment. The imported name meant
  is one in an `import` or re-export statement or an `import()` type; a long name destructured from `require`
  is not told.
- In a component file, a script tag whose `type` is not one of the JavaScript types the scan knows, such as
  `text/babel`, is taken as data: it is not read, and no coverage gap tells of it, unless its `lang` names a
  language that is not read, which is a gap.
- Of the configuration files of a project, 4 MiB in all are kept; a file that would pass that is a coverage
  gap.
- A `tsconfig.json` or `jsconfig.json` that extends a file outside the scanned directory, as a package of a
  monorepo scanned alone may, is a coverage gap: the file is not read, so the path aliases it declares are not
  followed. Scan from the repository root to include it. The same gap stands for an
  `extends` that is an absolute path, wherever it points, or that holds a backslash or a NUL character.
- The budget is 5,000 files in under 60 seconds and 1.5 GB of memory. Measured on 2026-12-24 on Linux,
  4 cores and 15 GB, with other load: 5,000 generated files of about 200 lines in about 22 seconds and
  1.3 GB. That is for files of that size; a project past the entry or member limit takes more time and memory. Measured
  the same day, with other load and Node 22: 5,001 files of about 400 lines in 41 to 42 seconds and 1,971 MiB,
  and 10,601 files of about 200 lines in 52.3 seconds and 2,119 MiB.
- `--timeout` and a cancel take effect between steps: a single long step, such as parsing one file (up to
  10 s), runs to its end first.
- Gateway requests: the GraphQL path is not looked for. A request header is not seen when it is set with
  `headers.set`, given as pairs or returned from a function, or when the address is joined with `+`.
- Hosts and paths: a host split over pieces joined with `+`, a host with a path or a port but no scheme,
  and a host or path written as an object key are not seen. A project's own route under a path that is
  looked for, such as `/auth/v1/login`, is reported as `probable`. A keyword connection string is not read
  past an unquoted value holding a single quote, `;` or escaped blank before `host=`, nor inside a command
  string; .NET forms with a spaced key before the host, or `Server=`, are not seen.
- Environment names: not read through `globalThis.process.env`, `Deno.env.toObject()`, a copy such as
  `{ ...process.env }` or a name held in a variable. An environment file is read only in part, and gives a
  gap, from a value that cannot be told from what follows it: for example one that starts with an apostrophe
  and has no closing one, a quoted value whose closing quote follows a backslash, an unquoted value ending in
  a single backslash with a line after it, text after a closing quote, or a line that is neither a comment nor an
  assignment. Lines such as `M: a` and `2FA=1`, valid for some readers, end the reading too. A double-quoted
  value ending in a backslash (`"C:\data\"`) can hide the names up to the next double quote with no gap.
  In an unquoted value that runs over several lines without a backslash, a later line that looks like an
  assignment is read as a name.
- A report over 64 MiB is refused by `render`, though `audit` writes it: about 48,000 findings reach that size.
- Project configuration: a value written as `env(NAME)` is not resolved. With more than one configuration file
  in the tree, their keys are reported and no value is used (the exposed schemas, an Auth hook). A function
  directory whose name is not one plain word is shown as `?`.
  A configuration file that is a link, is no regular file or is not valid UTF-8 is not read and is a gap; a
  `supabase` directory that is a link is not looked into, and only the count of skipped links shows it. One
  configuration rule makes at most 10,000 findings; over that the report says the rest are left out.
- A scan started inside `supabase/` reports the variables injected into functions as
  `code.env.project-variable`, and `SB_REGION`, `SB_EXECUTION_ID` and `DENO_DEPLOYMENT_ID` are not reported
  at all.

## Code findings and database objects

With a database or `--snapshot` and code in one audit, a code finding names the table, view, function or
bucket its call names (`reaches` in the JSON report, and on a line of its own under the
finding with `--verbose`), when the name is
written out or a constant of the project and the snapshot holds the object. Nothing is guessed, so some
calls name none:

- A call without a schema is not linked once any client factory is visibly given a `db` or `options`
  property, as which client a call is made on is not tracked. An options object the scan cannot read, one
  given by a spread, or a client a framework makes does not count, so such a client's other default schema
  is not seen and the link can be to the object in `public`.
- A realtime listener needs both its schema and its table written out. A filter with a spread or a computed
  key that cannot be read names none, also where the schema and table are written after the spread.
- Every finding of one listener chain names the table that chain listens to, a presence call included.
- A value that can hold one of several queries the scan recognises names an object only where all of those
  name the same one.
  It names none where a `schema(x)` call is one of several receivers, where the receivers differ by a member
  (`x ? db.storage : db`), or where more than about 1,000 calls would have to be looked back over.
- A schema given only as a type argument of an annotation is not seen, so the link is to the default schema.
- A call path that names two objects, and a call of confidence `possible`, name none. The destination bucket
  of a copy is not linked.
- A link can be wrong where an object is written to after it is made (`f.table = ...`, `Object.assign`),
  where a subclass overrides a field the call reads through `this`, where one variable can hold more than
  64 values (the report then shows a coverage gap), where a value can hold a recognised query or one made
  on a client the scan does not recognise (the recognised one alone is linked), and for a call on a client
  of another project, as which project a client belongs to is not tracked.
- An object name too long for a 100-column line is cut; the JSON report has it.

## Development

```sh
npm ci --ignore-scripts
npm run verify
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute, [SECURITY.md](SECURITY.md) for how to
report a vulnerability, and [docs/stability.md](docs/stability.md) for what the public contract is.

## Licence

[MIT](LICENSE). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
