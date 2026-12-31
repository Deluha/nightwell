# Tests

`tests/` is the only place tests live; a checker fails on a test file anywhere else.

| Path                   | Holds                                                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/setup/`         | The offline harness, loaded before every test file                                                                                                                                                      |
| `tests/api/`           | The public API and its committed report                                                                                                                                                                 |
| `tests/browser/`       | The HTML report in a real Chrome; skipped unless `NIGHTWELL_BROWSER` is `chrome` or a Chromium executable's absolute path                                                                               |
| `tests/cli/`           | The command-line interface                                                                                                                                                                              |
| `tests/gate/`          | The gate, the trusted ref and the CI recipe, run live against the fixture                                                                                                                               |
| `tests/codescan/`      | The code scan, with its performance budget on a corpus generated in a temporary directory                                                                                                               |
| `tests/report/`        | The renderers: the terminal summary, its encoding and its hostile-content tests                                                                                                                         |
| `tests/golden/`        | Golden files: the terminal summary and the JSON report of the primary snapshot; the terminal summary with the fixture's code joined, and of the code alone; the JSON report with code; the shim scripts |
| `tests/proofs/`        | Live proofs of what a scan does to the scanned database and what it may print (R1, R9, R10)                                                                                                             |
| `tests/checkers/`      | The repository checkers in `scripts/checkers/`                                                                                                                                                          |
| `tests/hooks/`         | The session hooks in `.claude/hooks/`: the output cap and the fail-open paths                                                                                                                           |
| `tests/hosted-verify/` | The shape of the hosted verification queries in `scripts/hosted-verify/`                                                                                                                                |
| `tests/dev/`           | The drift watch: what its probe names and looks up, its result file and issue (`scripts/dev/drift-*.ts`)                                                                                                |
| `tests/fixture/`       | The fixture's pins, canaries, config forms, manifest and oracle; live tests of the fixture, the shims' portability proof among them                                                                     |
| `tests/packaging/`     | What is published and how large, the rule pack's version in every report form, and an audit with no network                                                                                             |
| `tests/shims/`         | The shim loader and emitter, their golden scripts, the recognition of installed shims, and the live tests of apply, removal and auditing a target                                                       |
| `tests/snapshots/`     | The fixture snapshots (17 primary, 15), their provenance and their tests                                                                                                                                |

## Running

- `npm test` runs the offline suite. `npm run verify` runs it with every other gate.
- `npm run test:coverage` adds coverage; the thresholds in `vitest.config.ts` fail the run.

## The offline suite

The offline suite runs on a bare checkout, on Linux, macOS and Windows and on every supported Node line.
`tests/setup/offline.ts` blocks outgoing network connections, so a test that tries to reach a network or
a database fails instead of passing by accident.

## Live tests

Live tests need Docker and run on Linux only; they arrive with the fixture. One needs no Docker:
`tests/codescan/budget.live.test.ts`, the performance budget of the code scan at its full size, whose
smaller form (`budget.test.ts`) runs in the offline suite. A live test that cannot run
is reported as skipped, never as passed. They end in `.live.test.ts` and run with `NIGHTWELL_LIVE=1`; CI
runs every one on PostgreSQL 17. With `NIGHTWELL_LIVE=1` the files run one after another
(`vitest.config.ts`), because a proof's login role is visible to a snapshot of the fixture taken meanwhile.

`tests/proofs/` acts on the throwaway local fixture only: as its superuser through `docker exec` into the
fixture's container, and as a login role of its own that a proof creates with a random name and password and
always drops. The scan's statement log is read from the container's log for that role. A connection string
with a user and a password is never written as text there: `tests/proofs/live.ts` builds it from the
fixture's URL in `tests/collect/fixture-url.ts`, so the secret-scan allow-list needs no entry.

## Golden files

Golden files pin output. They are regenerated only for an intended change, through an explicit switch;
the diff is the reviewable proof, and a missing golden file fails the test. The JSON goldens and every
committed snapshot are validated against `schema/*.schema.json` (`tests/report/golden-json.test.ts`).
`tests/golden/messages.txt` pins one message per rule, database, code and configuration rules alike, chosen
by smallest finding id (`tests/report/messages.test.ts`). The switch is `NIGHTWELL_UPDATE_GOLDEN=1`, for example
`NIGHTWELL_UPDATE_GOLDEN=1 npx vitest run tests/report`.

The snapshots' files and commands are defined once in `tests/snapshots/paths.ts`, one entry per
PostgreSQL major. The live snapshot test of a variant runs only when the running fixture is on that
major (`running-major.ts`) and shares its check with the other variant (`fresh-collection.ts`).

## Conventions

- Paths in expected output are POSIX-style and relative.
- Test data is synthetic. No real key, token, host or project reference appears in a test.
