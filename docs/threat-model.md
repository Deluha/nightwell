# Threat model

Nightwell reads a project that its user may not fully trust — a database catalog, source code,
configuration — and produces reports that are read in terminals, browsers, CI systems and issue
trackers. This document states what is protected, from whom, and which test proves each control.

## Assets

| Asset                                             | Why it matters                                                                    |
| ------------------------------------------------- | --------------------------------------------------------------------------------- |
| The scanned database                              | Must not be changed, locked for long, or made to run code on the scanner's behalf |
| Secrets of the scanned project                    | Connection strings, keys and literal values must not reach any output             |
| The user's machine and CI                         | Output and scanned content must not execute anything or write outside the target  |
| The integrity of a report and of the lock-in gate | A report must not claim "nothing found" for what was not read                     |
| The published package                             | Users must receive what was built and tested from this repository                 |

## Adversaries

| Adversary                 | Capability                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| A hostile scanned project | Controls object names, definitions, comments, source text, paths and configuration values |
| A hostile input file      | Controls a snapshot, a gate baseline, a configuration file or an external rule pack       |
| A hostile pull request    | Changes code, suppressions, configuration, or this project's own guidance and CI          |
| A supply-chain attacker   | Publishes a malicious dependency or tampers with a build                                  |

## Trust boundaries

- Everything read is untrusted: database values, server messages, source text and paths, snapshots,
  baselines, configuration and external rule packs.
- Trusted: the package's own code, queries, allow-lists, shim templates, plan data and built-in rule
  pack, as published from this repository.
- This repository's guidance, CI and scripts are trusted only after a maintainer has read a change to
  them.

## The collector

What the database scan does with a scanned project, in `src/collect/`.

- **Statements.** The session sends only the fixed set: a read-only, repeatable-read transaction whose
  `SET LOCAL` preamble sets the search path to `pg_catalog`, a 15 s statement timeout, a 1 s lock
  timeout and a 30 s idle timeout (and a 120 s transaction timeout on PostgreSQL 17 and later); a savepoint
  around each page; the query files of the package; and `ROLLBACK`. Deparse queries run last, in pages
  of 200 objects; the others in pages of 1000. A page is keyed on the last row's key and the read ends
  only at a page with no rows, because the rows of a key may be none (an empty ACL, a table without
  columns); the queries that page over such keys leave them out of the page. A query stops at 200,000 rows across its pages and is recorded `limit-exceeded` when a row past the cap exists, keeping the rows up to the cap; a single-page query is bounded on the wire at one row past the cap (an Execute row limit), so the server sends no more. A snapshot larger than
  64 MiB (the size a reader accepts) is cut to fit: entries leave the end of its largest lists, except routines, which keep their place and lose their bodies from the end (a grant is read against its object's owner, so a dropped object would add findings), and the
  coverage entry of each query that lost rows reads `limit-exceeded` with the count left out; only a
  snapshot that cannot be cut to fit ends the scan with an error. A lock timeout on one relation's read or
  check is a `lock-timeout` gap for that relation; on the server, role-posture or preamble statements, which
  belong to no one relation, it ends the scan with an error that names the lock. One deadline (120 s by default) bounds the whole scan and
  closes the socket. The transaction is rolled back and the connection closed on every path.
- **Configuration relations.** A relation outside the system catalogs (cron jobs, Vault secret names,
  queue metadata, storage buckets) is read only after a catalog check shows it is a table with the
  columns the query reads, that the role may read them and that row security would not run for the
  role; a failed check is a named gap and the relation is never read. User mappings are read from the
  catalog view that holds their options, through a listed column exception that admits only the server
  and role names. The two platform migration relations (`auth.schema_migrations` and `storage.migrations`) are read the same way, one row each, and only the newest version string of each is kept; a string that is not short and plain is dropped. The scanner role is granted nothing on them, so a scan as that role names a gap and compares the rest. A scheduled command is stored only as its redacted token stream (literals redacted).
- **Wire bound.** Every free-text column the collector reads is bounded on the wire: the query measures it with `octet_length` against one cap (1 MiB, `MAX_INPUT_BYTES`, passed as a parameter), sends NULL for a field over it and sets an `over_cap` flag, so an oversized value never leaves the server; a role's settings are measured one setting at a time and in total, per settings row (a role has at most two: one for all databases and one for the current database): a setting over the cap is dropped, and the rest are kept, smallest first, only while the sum of each setting's size as `name=value` text stays within the cap, so each row is bounded to one cap on the wire (the others are dropped and the flag is set). A row so flagged is counted in its query's coverage entry, which reads `limit-exceeded`; its text is never stored, and a row whose name is the over-cap field is left out of the snapshot.
- **Connection.** The connection string is parsed by Nightwell, which accepts only `sslmode` and
  `application_name`. The driver is given an explicit value for every field it reads, so it reads no `PG*`
  variable and never the password file. A host that is not this machine needs TLS with the certificate
  verified; `sslmode` values that turn it off are refused there. An error names a class of failure in
  fixed wording and never holds the string, the user, the password, the name of a parameter or the server's
  message; a statement the server refuses is recorded in the coverage list by its SQLSTATE only, and one
  that no coverage entry can record (a savepoint that cannot be rolled back, a refused preamble) ends the
  scan with an error of fixed wording. The driver's JavaScript client is loaded from its own file, so
  `NODE_PG_FORCE_NATIVE` cannot switch it to the native binding. A named statement is never sent, so a
  transaction-mode pooler can serve the scan. The certificate authority to trust is given as a file
  (`--ssl-ca`, which must hold a PEM certificate and replaces the default trusted roots for the
  connection; the refusal echoes neither path nor content). `--tls-no-verify` turns verification off
  for a host that is not on the platform's host list in the rule pack, prints a warning that `--quiet`
  does not hide, and is recorded as `tls: unverified` in the snapshot and the report, whose terminal
  form repeats the warning. The refusal applies to host names that match the pack's platform host
  globs; an IP-address target is not recognised. A certificate authority or `--tls-no-verify` given
  for a connection that does not use TLS is refused before any connection. The posture of the
  connecting role (superuser, row-security bypass, owns user tables, can write) is read from
  world-readable catalogs, stored as four booleans without the role's name, and warned about in every
  output; `sql/scanner-role.sql` creates a role with column-level grants only. A connection string that
  still holds the documentation's placeholder password is refused before any connection. The hints
  that follow a connection error (host and user-name shapes, dashboard names) are text of the rule
  pack, chosen by the failure class and the host (compared in lower case, without a final dot); the
  message holds only fixed wording and that text.
- **Redaction.** Definitions are stored as keyword, identifier, operator and punctuation tokens. Every
  string, in any form, becomes a placeholder with a length bucket and no hash; numbers longer than six
  characters likewise; comments are dropped. A string the rule pack asks to keep is stored as the matched
  prefix or the exact value only. Only the string right after `execute`, and the first argument of a
  `format` or `pg_catalog.format` call that directly follows `execute`, is read as SQL: its keywords and
  identifiers are kept and marked dynamic, its own strings redacted, to two levels. Every other string,
  including an argument of `format` outside `execute`, is an ordinary literal and a placeholder. The
  length buckets are defined once in the model and the snapshot schema allows no other placeholder value. A routine in a language other than SQL and PL/pgSQL has no stored body. A role-setting value is
  one placeholder, except the value of a setting the pack names (the exposed-schema list), which is kept
  only when it holds identifier characters, commas and spaces; of a routine's settings only `search_path` is kept. A definition over 1 MiB or 100 000
  tokens is not stored and the query's coverage entry says so.
- **What redaction cannot hide.** Names — schemas, tables, columns, roles, routines, settings — are kept,
  and so is anything in dynamic SQL that lexes as an identifier: a secret that is the whole of a dynamic
  string would be kept as an identifier. The snapshot is labelled confidential.

## Controls

Controls in force today. A checker fails if a row names no test or a test that does not exist.

| #   | Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Test                                                                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| C1  | The offline suite cannot open a network or database connection                                                                                                                                                                                                                                                                                                                                                                                                                      | `tests/setup/offline.test.ts`                                                                                      |
| C2  | No platform identifier is hard-coded in the source; detection stays reviewable data                                                                                                                                                                                                                                                                                                                                                                                                 | `tests/checkers/conventions.test.ts`                                                                               |
| C3  | Only the command-line layer exits the process, writes to the console or reads the environment                                                                                                                                                                                                                                                                                                                                                                                       | `tests/checkers/conventions.test.ts`                                                                               |
| C4  | The production dependency tree equals a committed list, has no install script, and every lockfile entry comes from the registry with an integrity hash                                                                                                                                                                                                                                                                                                                              | `tests/checkers/conventions.test.ts`                                                                               |
| C5  | No secret file or build artifact is tracked                                                                                                                                                                                                                                                                                                                                                                                                                                         | `tests/checkers/conventions.test.ts`                                                                               |
| C6  | An outside pull request cannot change guidance, CI, scripts or scanner configuration unread                                                                                                                                                                                                                                                                                                                                                                                         | `tests/checkers/path-guard.test.ts`                                                                                |
| C7  | Protected paths have code owners, and the guidance stays consistent with the tree                                                                                                                                                                                                                                                                                                                                                                                                   | `tests/checkers/guidance-integrity.test.ts`                                                                        |
| C8  | The binary refuses an unsupported runtime and rejects unknown input with a usage error                                                                                                                                                                                                                                                                                                                                                                                              | `tests/cli/run.test.ts`                                                                                            |
| C9  | The collector's session sends only the fixed statement set and the shipped query files; any other text is refused before it reaches the socket; a keyset read ends only at a page with no rows; a statement failure that no coverage entry records leaves as a fixed message                                                                                                                                                                                                        | `tests/collect/collect.live.test.ts`, `tests/collect/collect.test.ts`, `tests/collect/queries.test.ts`             |
| C10 | The connection reads no `PG*` variable and no password file; a host off this machine needs verified TLS, turned off only by a recorded, warned opt-out that a platform host refuses; a named statement is never sent; connection errors carry fixed wording and, from the rule pack, a hint chosen by failure class and host, never the string, the user, the password, a parameter's name or the server's text; the JavaScript client is used whatever `NODE_PG_FORCE_NATIVE` says | `tests/collect/connection.test.ts`, `tests/collect/connection-realities.test.ts`, `tests/collect/tls.live.test.ts` |
| C11 | Redaction is default-deny: strings, long numbers and comments never reach the snapshot, role-setting values are placeholders, only `execute` makes a string dynamic SQL, placeholder values are model length buckets, and no canary appears in any form                                                                                                                                                                                                                             | `tests/collect/redact.test.ts`, `tests/model/schemas.test.ts`                                                      |
| C12 | The lexer is total, agrees with the server's scanner, and is capped (1 MiB per definition, 100 000 tokens, 63 characters per operator) and fuzzed, with linear time on operator runs                                                                                                                                                                                                                                                                                                | `tests/collect/lexer.test.ts`                                                                                      |
| C13 | The snapshot is canonical: no object identifiers, every array sorted, partitions rolled up whatever the order of the rows, relations keyed by schema and name together, a gap recorded for each query that did not complete                                                                                                                                                                                                                                                         | `tests/collect/snapshot.test.ts`                                                                                   |
| C14 | A scan leaves the scanned database unchanged: a schema-only dump of the whole database is identical before and after a full `audit`                                                                                                                                                                                                                                                                                                                                                 | `tests/proofs/scan.live.test.ts`                                                                                   |
| C15 | The server's own statement log for the scanner's session holds only the fixed statements and the text of the shipped query files, and the query files it holds are those the collector reports as run                                                                                                                                                                                                                                                                               | `tests/proofs/scan.live.test.ts`                                                                                   |
| C16 | A scan calls neither the objects that shadow built-ins (`public.now`, the `public.=` operator) nor the canary functions: their bodies raise an error that names them, the scan completes, and the function statistics show no call                                                                                                                                                                                                                                                  | `tests/proofs/scan.live.test.ts`                                                                                   |
| C17 | No canary credential, in raw, base64, base64url, URL-encoded, hex or lower-case form, and no password or host and port of the connection string appears in the snapshot, the JSON report, the terminal output (colour on and off, verbose), an error and its stack, or the standard error                                                                                                                                                                                           | `tests/proofs/secrets.live.test.ts`                                                                                |
| C18 | Hostile content of the scanned database is neutralised: the terminal output of a live audit holds no control, escape, bidirectional or zero-width character, every hostile name appears there as a visible escape, and the JSON report holds none raw                                                                                                                                                                                                                               | `tests/proofs/hostile.live.test.ts`                                                                                |
| C19 | One encoder writes every value printed to a terminal: controls, bidirectional and zero-width characters become visible escapes, a backslash is doubled, and the output is cut only after encoding                                                                                                                                                                                                                                                                                   | `tests/report/encode.test.ts`, `tests/report/terminal.test.ts`                                                     |
| C20 | The committed report golden, every committed snapshot and the report the API produces validate against the schemas that ship in the package                                                                                                                                                                                                                                                                                                                                         | `tests/report/golden-json.test.ts`                                                                                 |
| C21 | The parsers of rule files, snapshots and reports have size, depth and time caps, accept no YAML alias or custom tag, and are fuzzed                                                                                                                                                                                                                                                                                                                                                 | `tests/engine/fuzz.test.ts`, `tests/api/parse.test.ts`, `tests/model/validate.test.ts`                             |
| C22 | Scan limits and lock budgets hold on large and hostile catalogs: a lock held exclusively is a named `lock-timeout` gap, a schema change waits no longer than the scan, a killed client leaves no open transaction, and a catalog of 5,000 tables and 10,000 policies, and one with a 100 MB function body, a million comments and a 10,000-node call cycle, are read within the deadline and 1 GiB of memory                                                                        | `tests/proofs/budgets.live.test.ts`                                                                                |
| C23 | `snapshot --pseudonymize` replaces every name a person chose with an HMAC-SHA256 pseudonym under a key that is random per run and never stored or printed; the names the pack uses stay, and a platform object stays by position only. Limits: a user name equal to a kept name stays readable, and a cron schedule, the coverage detail and a routine language are kept as they are                                                                                                | `tests/engine/pseudonymize.test.ts`, `tests/cli/commands.test.ts`                                                  |

## Planned controls

These arrive with the feature they protect; each moves into the table above, with its test, in the
phase named.

| Control                                                                                          | Phase |
| ------------------------------------------------------------------------------------------------ | ----- |
| Every output form beyond the terminal and JSON encodes untrusted values for its context          | 8, 9  |
| The code scan reads regular files only, follows no link out of its root and executes nothing     | 4     |
| Shim SQL carries no value from the scanned project; the self-check reports unsafe setups         | 6     |
| The lock-in gate takes its configuration from the trusted branch under an untrusted pull request | 9     |
| Releases are built once, published with provenance and compared after publishing                 | 10    |

## Non-goals

- **A hostile server at protocol level.** Nightwell defends against hostile content in a database, not
  against a server that attacks the client through the wire protocol.
- **A committer who obfuscates code.** The code scan and the lock-in gate are drift guards. They do not
  stop someone with commit rights who deliberately hides a dependency.
- **Shims are not authentication.** The compatibility shims keep existing SQL valid. They authenticate
  nobody and trust the settings the application provides.
