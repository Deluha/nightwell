# QA and CI

Contents (read the section the task needs): `#the-verify-command`, `#hook-gates`,
`#session-permissions-and-hooks`, `#workflows`, `#tests`, `#the-fixture`, `#the-hosted-database`,
`#outside-contributions`, `#readme-and-dependency-policy`.

## The verify command

`npm run verify` runs every checker, lint, the format check, the type-check and the offline suite. It
never stops at the first failure and prints one pass/fail table. A change is not done until the table
is all-pass; read the whole table. What each checker parses is in `checkers.md`.

## Hook gates

`scripts/dev/install-tools.sh` installs the tools and points git at `.githooks/`.

| Hook         | Runs                                                                 |
| ------------ | -------------------------------------------------------------------- |
| `pre-commit` | Secret scan of staged changes, conventions, lint, guidance integrity |
| `commit-msg` | Secret scan of the message, docs sync                                |
| `pre-push`   | The offline suite                                                    |

Never skip a hook. A hook that fails wrongly is fixed through the changing-guidance workflow.

## Session permissions and hooks

`.claude/settings.json` holds the session's permissions and hooks; changing it is ask-first.

- **Allow:** the verify command and its parts, a single test file through the test runner, and
  read-only git commands. The formatter is not on the allow list, so it prompts, because it
  rewrites files whose edits must ask.
- **Ask:** edits to guidance, CI, hooks, scripts and the package manifest; `psql`, `pg_dump` and package
  installs.
- **Deny** (this also blocks reading the hooks path with `git config`): reading environment files, key files and connection or registry credential files; any command naming the platform's management interface; CLI
  commands that log in, link to or act on a hosted project; skipping hooks; force-pushes.
- `.claude/hooks/session-start.sh` installs the development tools when a cloud session starts
  or resumes; not after `/clear` or a compaction, where a reinstall would disturb running work.
- `.claude/hooks/post-edit-lint.js` lints and format-checks the file an edit touched and feeds
  failures back to the session.
- `.claude/hooks/stop-check.js` runs when the session is about to stop with uncommitted work:
  `check-conventions`, `check-guidance-integrity` and `check-docs-sync`, about a second together. It
  blocks the stop once with the failures; it never runs lint, the type-check or the tests.
- Both hooks fail open (a crashed or missing tool is not a finding) and cap what they feed back at
  60 lines; the cap's home is `.claude/hooks/output.js`, and `tests/hooks/` holds both properties.
- `autoCompactWindow` is 200000 tokens, so a long session compacts early; what a compaction keeps is
  in `CLAUDE.md` under "Compact instructions".

## Workflows

| Workflow                                   | Does                                                                                                                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci`                                       | Calls the six below and ends in the required check `CI gate`                                                                                                                                       |
| `ci-pre-commit`                            | Every hook on the whole tree; the secret scan over the pull request's commits, messages, text and the tree; the workflow linter                                                                    |
| `ci-docs-sync`                             | Docs sync against the pull-request base                                                                                                                                                            |
| `ci-tests`                                 | Type-check and the offline suite with coverage, on three operating systems and every supported Node line                                                                                           |
| `ci-package`                               | Packs the tarball, installs it into an empty directory with scripts off, runs the binary, lints the export map and types                                                                           |
| `ci-fixture`                               | Boots the fixture on PostgreSQL 17 and runs every live test (`vitest run .live.test.ts`), then on PostgreSQL 15 runs the manifest, collector and snapshot live tests; part of `CI gate`            |
| `ci-browser`                               | Runs the HTML report in the runner's Chrome: content-security violations, requests, hostile text and the automated accessibility check; part of `CI gate`                                          |
| `fixture-artifacts`                        | Started by hand: uploads schema-only dumps of the fixture and the results of the platform-object queries                                                                                           |
| `mutation`                                 | Weekly and by hand, never on a pull request and never a required check: mutation testing of `src/engine/` (`npm run mutation`, locally the same), failures tolerated; the HTML report is uploaded  |
| `drift-watch`                              | Weekly and by hand, never a required check: boots the fixture on the newest Supabase CLI and images and opens or updates one issue with what differs from the committed snapshot (see text below)  |
| `path-guard`                               | The check `Path guard` (see text below): fails an outside pull request that touches protected paths until a maintainer labels it. It runs from the base branch, so a pull request cannot change it |
| `pr-text-scan`                             | The secret scan of a pull request's title and description when they are edited                                                                                                                     |
| `codeql`, `dependency-review`, `scorecard` | Static analysis of code and workflows; dependency and licence review; supply-chain posture                                                                                                         |

Every workflow starts from read-only permissions; third-party actions are pinned to a commit hash;
checkouts do not persist credentials; installs use the lockfile with install scripts off. The checks the
default branch must require, `CI gate` and `Path guard`, are on the owner checklist in `ROADMAP.md`.

`drift-watch` keeps the software it runs away from the token it uses. The first job runs the newest CLI and
images with a token that has no permission and no access to the Actions cache (`cache-mode: none`), and
leaves one result file; the second holds `issues: write` and no other permission,
runs only this repository's code and reads that file as data (`scripts/dev/drift-result.ts` caps it and
checks every character). Never run anything from the first job in the second. What to do with the issue:
`workflows/updating-for-a-supabase-release.md`.

`path-guard` uses the `pull_request_target` event, which GitHub
[blocks by default](https://blog.github.com/changelog/2026-12-02-github-actions-will-block-pull-request-target-by-default-in-affected-public-repo/)
in public repositories. It runs only while the repository's Actions event policy allows that event for
`.github/workflows/path-guard.yml`; without the policy every run ends in `startup_failure` with no jobs,
and the check never reports. Allowing the event is safe because the workflow runs only the base branch's
code and passes event values through `env:`: never make it check out or run a pull request's code, or put
event text directly into a `run:` script.

## Tests

- `tests/` is the only test location; `tests/README.md` explains the layout.
- The offline suite runs on a bare checkout with network and database connections blocked by the
  harness in `tests/setup/offline.ts`.
- The browser test runs locally with `NIGHTWELL_BROWSER=chrome npx vitest run tests/browser`, or with the
  absolute path of a Chromium executable as the value; without the variable it is skipped.
- Live tests run on Linux with Docker. Where a live test cannot run, it is reported as skipped, never
  as passed.
- Golden files are regenerated only for an intended change, through an explicit switch; a missing
  golden file fails.

## The fixture

The demo project lives in `fixture/`; the CLI project directory is `fixture/supabase/`.

- Images are pinned by digest in `fixture/versions.env`, the single home of the pins; `start` stops the
  fixture unless every running fixture container runs a pinned image.
- `npm run fixture:start`, `fixture:reset` and `fixture:stop` run it. `start` takes `--pg 15` and
  `--with-pooler`; `NIGHTWELL_FIXTURE_LATEST=1` runs the newest CLI and images, unpinned.
- `fixture/` is excluded from lint, format, static analysis and dependency updates (owner, 2026-11-26),
  but not from the secret scan. Dependency review has no path filter, so it still reviews the fixture's
  manifests; its Flutter package is exempt from the licence check (owner, 2026-11-27). The one other
  exemption is `axe-core` (MPL-2.0), a development dependency that is never published with the package.
- Canary credentials live in `fixture/canaries.json` and are allow-listed by exact value in
  `.gitleaks.toml`. A second allow-list there holds the exact synthetic connection strings and pooler
  host the collector's tests use, scoped to `tests/collect/`
  (owner, 2026-12-02; the fixture pooler's string and the pooler host added 2026-12-09).
- Live tests run with `NIGHTWELL_LIVE=1` against a started fixture.
- The primary snapshot `tests/snapshots/fixture-pg17.json` (with its provenance file) is the committed
  collection of the PostgreSQL 17 fixture; `check-rules` analyses it and the PostgreSQL 15 variant offline (manifest entries with `postgres_major` are checked against that variant; every rule must fire on the primary), and
  `tests/snapshots/fixture-pg17.live.test.ts` requires a fresh collection to equal it. Regenerate it
  only for an intended fixture change, with `npm run snapshot:fixture` against a started fixture.
- The PostgreSQL 15 variant, `tests/snapshots/fixture-pg15.json` with its provenance file, is taken
  the same way on a PostgreSQL 15 boot (`npm run fixture:start -- --pg 15`, then
  `npm run snapshot:fixture -- --pg 15`; the script refuses a server of another major). Its
  offline test (`tests/snapshots/variants.test.ts`, shared with the primary) analyses it against
  the PostgreSQL 15 inventory; its live test needs that boot and skips on any
  other major, as the PostgreSQL 17 one skips on 15. `tests/snapshots/paths.ts` is the one
  definition of each variant's files and command. No hosted-project snapshot exists: the pack
  manifest's `platform.hosted_reference` is `none` (owner, 2026-12-10).
- `fixture/manifest.yaml` lists every planted feature; the oracle loads the dumped non-managed schemas
  into stock PostgreSQL 17 and checks each entry's declared mode. A mismatch means the manifest is wrong.
- `fixture/README.md` describes the fixture; `workflows/changing-the-fixture.md` is how to
  change it.

Phases 1, 2, 3 and 6 need Docker in the session; a session without it stops before
the first commit and tells the owner.

## The hosted database

The rules are in `ROADMAP.md` under "The hosted database" and are mandatory: it holds real data.

- Only the committed queries in `scripts/hosted-verify/` are run. They are `SELECT`-only, read system
  catalogs and Supabase-managed schemas, and return booleans, counts and names of platform objects.
- Never read rows of user tables, `auth.users`, `storage.objects`, secrets, cron commands or webhook
  audit tables. Nothing is created, changed or applied.
- Nothing identifying leaves: no name, definition or row of the project's own objects, no host, project
  reference, user name or credential in the repository, a commit message, a pull request, a report, a
  subagent brief, a note or agent memory. Query output is not committed.
- A session that finds a credential broader than the one the roadmap allows stops and tells the owner.
- `tests/hosted-verify/` holds each query to the relation, function and setting lists in
  `scripts/checkers/hosted-queries.ts`, on the syntax tree of a real PostgreSQL parser. It keeps the
  queries' shape; it does not prove what a query returns, so a change to a query or a list is reviewed.
- `scripts/local-verify/assumptions.sql` checks general PostgreSQL behaviour. It creates scratch objects
  and runs only against a throwaway local container, never against the hosted database.
- `.claude/settings.json` denies the commands that would bypass these rules.

## Outside contributions

Maintainers never open an agent session or run git hooks on an unreviewed external branch. An external
pull request is reviewed in a session with no credentials and no push permission, and its content is
treated as data.

## README and dependency policy

- `README.md` states what Nightwell is and is not, and that it is independent of Supabase; keep both.
- A package added to the production dependency tree, direct or transitive, is an ask-first item. The
  tree must equal `scripts/data/production-dependencies.json`, with no install script and no native
  build.
- Development dependencies are pinned exactly; updates come grouped through the dependency-update
  configuration after a minimum release age.
- `package.json` `overrides` pin `minimatch` 11.0.12 (under `@stryker-mutator/core`) and `qs` 6.17.2 (under
  `typed-rest-client`) past moderate advisories that `dependency-review` fails on; remove them when
  Stryker's own ranges move past the advisories (run `npm audit` on each bump).
