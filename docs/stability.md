# Stability policy

## The public contract

- The command-line interface: commands, flags and exit codes.
- The file formats: report, catalog snapshot, rule pack, gate baseline and configuration file. Each
  carries its own schema version.
- Finding ids and rule ids.
- The exported API. It is pinned by `docs/api-report.d.ts`, and a change to that report is reviewed as an
  API change.

Everything else — module layout, internal functions, message wording, the order of unordered output —
may change in any release.

## Exit codes

| Code | Meaning                                                                           |
| ---- | --------------------------------------------------------------------------------- |
| 0    | The command finished, whatever the scan found                                     |
| 2    | A usage or configuration error, including an input file that fails its schema     |
| 3    | A connection or runtime error, including a scan that passes its deadline          |
| 4    | Coverage is incomplete; `--allow-gaps` on `audit` or `snapshot` turns this into 0 |

When more than one applies, the order is 2, 3, then 4.

## Versions

- During 0.x, a breaking change ships only in a minor version and is listed under "Breaking" in the
  release notes.
- A patch release may add rules and correct false positives or false negatives. It never changes an
  existing rule's id or severity.
- A deprecation warns on standard error for one minor version before removal.
- Rule ids are never reused. A retired or split rule names what replaces it.

## Supported runtimes

Node.js 22, 24 and 26. The binary checks the version before it does anything else.

## Scanned servers

PostgreSQL 15 and 17 are tested. PostgreSQL 14 and 16 are accepted and reported as untested.
