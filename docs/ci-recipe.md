# Running the lock-in gate in CI

This recipe runs `nightwell check` in GitHub Actions against a local Supabase stack built from your
repository, so that a pull request that adds a tie to the platform fails. A tie is a dependency, not a
defect: the gate only says that the change adds one your baseline does not record.

The gate guards against drift. It is not a control against a committer who obfuscates code.

The package is not published yet: `0.1.0` below stands for the first release.

Where a statement about GitHub, npm packaging or the Supabase CLI rests on a source, it is linked beside
it; the sources were read on 2026-12-30.

## The workflow

It expects the Supabase project in `supabase/` at the root of the repository and the gate baseline,
`nightwell.baseline.json`, committed beside it (see [First-time set-up](#first-time-set-up)). Replace
`main` with your default branch.

```yaml
name: nightwell
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  gate:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 22
      - name: Install the Supabase CLI and nightwell
        working-directory: ${{ runner.temp }}
        run: |
          mkdir -p nightwell-tools
          npm install --prefix ./nightwell-tools supabase@3.4.0 nightwell@0.1.0
          echo "$RUNNER_TEMP/nightwell-tools/node_modules/.bin" >> "$GITHUB_PATH"
      - name: Start the local stack
        run: supabase start
      - name: Take the local database address from the CLI
        run: |
          url="$(supabase status -o env | sed -n 's/^DB_URL="\(.*\)"$/\1/p')"
          test -n "$url"
          echo "::add-mask::$url"
          echo "NIGHTWELL_DATABASE_URL=$url" >> "$GITHUB_ENV"
      - name: Write the reports
        run: |
          nightwell audit --db env:NIGHTWELL_DATABASE_URL --format json --out "$RUNNER_TEMP/nightwell-report.json"
          nightwell render "$RUNNER_TEMP/nightwell-report.json" --format html --out "$RUNNER_TEMP/nightwell-report.html"
      - name: Gate the pull request
        if: github.event_name == 'pull_request'
        env:
          BASE_REF: ${{ github.base_ref }}
        run: nightwell check --trusted-ref "refs/remotes/origin/$BASE_REF" --db env:NIGHTWELL_DATABASE_URL --format annotations
      - name: Keep the result of the pull request as SARIF
        if: ${{ !cancelled() && github.event_name == 'pull_request' }}
        env:
          BASE_REF: ${{ github.base_ref }}
        run: nightwell check --trusted-ref "refs/remotes/origin/$BASE_REF" --db env:NIGHTWELL_DATABASE_URL --format sarif --out "$RUNNER_TEMP/nightwell.sarif"
      - name: Gate the push
        if: github.event_name == 'push'
        run: nightwell check --db env:NIGHTWELL_DATABASE_URL --format annotations
      - name: Keep the result of the push as SARIF
        if: ${{ !cancelled() && github.event_name == 'push' }}
        run: nightwell check --db env:NIGHTWELL_DATABASE_URL --format sarif --out "$RUNNER_TEMP/nightwell.sarif"
      # Optional, for a private repository only, because the reports are confidential.
      # - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
      #   if: ${{ !cancelled() }}
      #   with:
      #     name: nightwell-reports
      #     path: |
      #       ${{ runner.temp }}/nightwell-report.json
      #       ${{ runner.temp }}/nightwell-report.html
      #       ${{ runner.temp }}/nightwell.sarif
      #     retention-days: 3
      - name: Stop the local stack
        if: always()
        run: supabase stop --no-backup
```

- The tools are installed in a directory of the runner, out of the pull request's reach, so that the
  checkout's `.npmrc` and `package.json` have no say in what is installed. The CLI is installed as one
  project's dependency, the way its docs describe an npm install
  ([getting started](https://github.com/supabase/supabase/blob/master/apps/docs/content/guides/local-development/cli/getting-started.mdx)).
- `fetch-depth: 0` fetches all history for all branches and tags
  ([actions/checkout](https://github.com/actions/checkout)), the base branch, which is the trusted ref,
  among them.
- The base branch's name reaches the shell through `env`, never as an expression inside `run`
  ([secure use](https://docs.github.com/en/actions/reference/security/secure-use)).
- The ref is given in full, `refs/remotes/origin/<branch>`: a short name can be ambiguous or read as a
  commit id, and is then refused.
- A check exits 4 when coverage is incomplete. `nightwell audit` lists each gap; if you accept them,
  add `--allow-gaps` to the `audit`, `render` and `check` commands. With `--trusted-ref`, a gap that the
  base branch's baseline does not record still fails the check (`gate-changed`). A harmless change can fail
  on this too, for example a new `requirements-dev.txt` or `pubspec.yaml` that names the SDK; see
  [After an accepted change](#after-an-accepted-change).

### The database address

`supabase status` takes `-o env`
([CLI reference](https://github.com/supabase/supabase/blob/master/apps/docs/spec/cli_v1_commands.yaml)).
The name `DB_URL` in that output is not documented: it was observed with CLI 3.4.0, and the step fails
when it is missing (`test -n`). The workflow reads the address at run time and passes it in
`NIGHTWELL_DATABASE_URL`; no address is written in the workflow, and the workflow uses no secret.

### Never against production

Point this workflow at the local stack only. Whoever opens a pull request chooses what runs in it, so a
production address given to the job would be within their reach. The gate also asks about what the
change would build, which a production database does not hold yet.

### Reports are confidential

A report describes your project's structure. Read access to the repository is all that downloading a
run's artifacts requires
([GitHub Docs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)),
which on a public repository does not restrict it to your team: do not upload there. The upload step is
commented out; use it in a private repository only, with a short retention.

## What makes the workflow trustworthy

The `pull_request` event runs in the context of the pull request's merge commit
([events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)),
so treat the workflow as something its author can edit.

`--trusted-ref` takes the configuration file and the gate baseline from the base branch, and fails when
the head changes them or leaves more files unread. It protects against a pull request that edits those
to get past the gate. It does not protect against a pull request that edits the workflow itself: that
change can drop the step, drop the flag, install another version or give `--snapshot` a file of its own.

So none of these may come from the head: the workflow, the tool's version and a `--snapshot` file. As the
owner, require a review from code owners for changes under `.github/` and to the `CODEOWNERS` file itself,
which may lie elsewhere: the file must be on
the base branch, and "Require review from Code Owners" enabled in the branch rule
([about code owners](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners)).

## First-time set-up

1. On the default branch, with the same versions of the CLI and of `nightwell` as the workflow, start
   the local stack and set `NIGHTWELL_DATABASE_URL` as the workflow does.
2. Run `nightwell check --update-baseline --db env:NIGHTWELL_DATABASE_URL`. It exits 4 and writes
   nothing when coverage is incomplete, unless `--allow-gaps` is given.
3. Commit `nightwell.baseline.json` to the default branch. Until it is there, a pull request's check
   exits 2.

### After an accepted change

A pull request that adds a tie fails. To accept the tie, merge it despite the failed check, then run
step 2 on the default branch and commit the file. A pull request that changes the baseline itself also
fails (`gate-changed`), because the check takes the baseline from the base branch.

When the base branch's baseline has changed since a pull request's last run, re-running the old job fails
with `baseline-changed`; update the branch instead of re-running.

### When the check says `pack-changed`

The rules of the running `nightwell` differ from those the baseline was made with, and a finding is new
under them. After an upgrade, run step 2 with the new version on the default branch and commit the file.
With `--trusted-ref`, `pack-changed` does not fail when the base branch's `package.json` lists
`nightwell` at exactly the running version.

## SARIF upload to code scanning (optional)

Uploading SARIF needs `security-events: write`
([uploading a SARIF file](https://docs.github.com/en/code-security/code-scanning/integrating-with-code-scanning/uploading-a-sarif-file-to-github)),
so it is a separate job and not part of the default. Give it the gate job's steps from the checkout to the database address, then these:

```yaml
upload-sarif:
  if: github.event_name == 'push'
  runs-on: ubuntu-latest
  permissions:
    contents: read
    security-events: write
    actions: read # only required for workflows in private repositories
  steps:
    # The gate job's steps from the checkout to the database address go here.
    - name: Write the SARIF file
      run: nightwell audit --db env:NIGHTWELL_DATABASE_URL --format sarif --out "$RUNNER_TEMP/nightwell-audit.sarif"
    - uses: github/codeql-action/upload-sarif@915412ff23e8b7659517e607487dbeae018f2934 # v4.39.5
      with:
        sarif_file: ${{ runner.temp }}/nightwell-audit.sarif
```

## Exit codes

See [Exit codes](stability.md#exit-codes). The classes that fail a check are in
[The gate](stability.md#the-gate).

## Known limits

- The gate catches drift. Code written to hide a call from the scan is not caught.
- An accepted tie cannot be recorded inside the pull request that adds it. Merge it despite the failed
  check, then run `check --update-baseline` on the default branch and commit the file
  ([After an accepted change](#after-an-accepted-change)).
- An external rule pack inside the repository is compared by bytes, so a checkout that converts line
  endings to CRLF counts as changed.
- A pointer file of a large-file store in a scanned path is read as it is, not the file it stands for.
- A pull request that stops tracking an ignored file that a `tsconfig` points to passes, and so does an
  `extends` that resolves into a committed `node_modules`.
- A submodule's content is never read; only its commit in the index is compared.
- A file the baseline already lists as skipped can gain ties unseen.
- Some gaps count once however much they cover, such as a second import in the same file that is too long to
  follow, or a file listing that stopped at its limit. When the baseline records such a gap, more ties can
  hide behind it unseen.
- Coverage gaps are compared by query, status and count: a head that removes one gap and adds another of
  the same query and status is not seen. A baseline that counts gaps which are gone hides as many new ones;
  refresh it from a clean checkout after gaps go away. An input that is no longer scanned keeps its recorded
  gaps.
- `check --update-baseline --out <file>` with a directory that cannot be written writes the baseline and
  then exits 2.
