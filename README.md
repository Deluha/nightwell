# Nightwell

Nightwell audits a Supabase project and reports its ties to the Supabase platform: what in the database,
the project configuration and the JavaScript or TypeScript code depends on Supabase, what the tool could
not see, and a plan for moving to plain PostgreSQL.

> **Status: in development.** No release exists yet. This build scans a database and reports its ties
> (`audit`, `snapshot`, `render`, `rules`, `reads`), and it reads and parses the JavaScript and TypeScript of the working
> directory and follows its client calls, which no rule of the built-in pack checks yet. The built-in code
> rules, the scan of project configuration and the migration plan are not built yet. The first release is planned in [ROADMAP.md](ROADMAP.md), and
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
- A name shared by two script blocks of one component is not linked, and a very long chain of parameters or a
  very large project reaches a limit, which is reported as a coverage gap.

## Development

```sh
npm ci --ignore-scripts
npm run verify
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute, [SECURITY.md](SECURITY.md) for how to
report a vulnerability, and [docs/stability.md](docs/stability.md) for what the public contract is.

## Licence

[MIT](LICENSE). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
