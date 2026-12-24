# Nightwell

Nightwell audits a Supabase project and reports its ties to the Supabase platform: what in the database,
the project configuration and the JavaScript or TypeScript code depends on Supabase, what the tool could
not see, and a plan for moving to plain PostgreSQL.

> **Status: in development.** No release exists yet. This build scans a database and reports its ties
> (`audit`, `snapshot`, `render`, `rules`, `reads`), and it reads and parses the JavaScript and TypeScript of the working
> directory, follows its client calls, reads the project configuration (`supabase/config.toml`, `config.json` or
> `config.jsonc`) and reports the ties of both. The migration plan is not built yet. The first release is planned in [ROADMAP.md](ROADMAP.md), and
> [RELEASE_NOTES.md](RELEASE_NOTES.md) records what has been built so far.

## What it is

- A command-line tool and a typed library, distributed through npm, for Node.js 22, 24 and 26 (22.18 or later, 24.11 or later).
- **Read-only.** Nightwell never writes to the project it scans and never migrates data. It emits files;
  you apply them.
- **Destination-neutral.** It recommends, ranks and defaults to no destination. Stock PostgreSQL is the
  yardstick for "portable", not a recommendation.
- **Factual.** A tie is a dependency, not a defect. Every detection rule is written from public sources,
  cites them, and is proven against the demo project in this repository.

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
- PostgreSQL drivers are the packages the rule names, by their registry names: an import through a
  `deno.land/x/` URL is not seen, and an import does not show which database is used. Generated types are
  known by their shape alone, `Database` and `Json` declared and exported by one file, so types written by
  hand in that shape are reported, and generated types split over files or edited out of it are not.
- A name shared by two script blocks of one component is not linked, and a very long chain of parameters or a
  very large project reaches a limit, which is reported as a coverage gap.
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
- Project configuration: a value written as `env(NAME)` is not resolved. With more than one configuration file
  in the tree, their keys are reported and no value is used (the exposed schemas, an Auth hook). A function
  directory whose name is not one plain word is shown as `?`.
  A configuration file that is a link, is no regular file or is not valid UTF-8 is not read and is a gap; a
  `supabase` directory that is a link is not looked into, and only the count of skipped links shows it. One
  configuration rule makes at most 10,000 findings; over that the report says the rest are left out.
- A scan started inside `supabase/` reports the variables injected into functions as
  `code.env.project-variable`, and `SB_REGION`, `SB_EXECUTION_ID` and `DENO_DEPLOYMENT_ID` are not reported
  at all.

## Development

```sh
npm ci --ignore-scripts
npm run verify
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute, [SECURITY.md](SECURITY.md) for how to
report a vulnerability, and [docs/stability.md](docs/stability.md) for what the public contract is.

## Licence

[MIT](LICENSE). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
