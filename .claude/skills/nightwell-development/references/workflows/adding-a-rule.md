# Workflow: adding or changing a rule

For any change to a rule in `packs/`: a new rule, a changed matcher or message, a retired rule. The
format and the matcher vocabulary are in `../domain/rule-files.md`; read it first.

## Preconditions

- ⚑ Ask first when the change sets or changes a rule's severity, adds a matcher kind, adds an accepted
  source host, or changes a category, area or tie kind: these are ask-first items. A rule's severity is
  the owner's call.
- A public source from the accepted hosts shows the dependency (R3). It is read at the time of use; what
  cannot be verified is recorded as unverified.
- The fixture can fire the rule: a planted feature or a committed variant snapshot (R4). A new planted
  feature follows `changing-the-fixture.md`.

## Steps

1. Search the pack for a rule that already covers the dependency (`rg` over `packs/`); extend it
   instead of adding a near-duplicate.
2. Read the source and record a pinned permalink: a file at a commit, or a documentation page, with the
   date read. A claim the source does not show is recorded as unverified, never filled in from memory.
3. Write the rule in the family file `packs/database/<family>.yaml`: id (`db.<family>.<name>`, never
   reused), title, area, category, severity, tie kind, status (`experimental` or `stable`), `since` (the
   pack version it arrives in), `verified`, component and licence, rationale, resolution, message,
   sources with the date read, and the matcher. The message states facts and uses only `{subject}` and
   `{matched}` (R11).
4. Add the id to the `added` list of the changelog version in `packs/manifest.yaml`, and to the
   manifest's `files` (a path relative to `packs/`) when the file is new. A retired rule moves to
   `retired` with what replaces it.
5. Plant or reuse a fixture entry. A new planted feature follows `changing-the-fixture.md`; after any
   change to the fixture, regenerate the primary snapshot with `npm run snapshot:fixture` against a
   started fixture and read its diff.
6. Add the rule id to the `expected_rules` of the fixture manifest entries it must fire on, and to no
   other entry: audit the live fixture and map each finding to the entry's location objects by the
   subject conventions in `../domain/findings.md`. An entry whose tie needs a rule that is not written
   yet is a manifest entry with `pending: true` (none remains today). A control that gets a finding with a severity other than portable is a false
   positive to report.
7. Run `node scripts/check-rules.ts`, then `npm run verify`. `loadRulePack()` names the file and rule id
   of any failed check.

## Verification

- `npm run verify` passes, including the rule tests and `check-rules`, which holds every rule to R3 and
  R11 and to the fixture: it fires on the primary snapshot, and the findings on each manifest entry
  equal its `expected_rules`; the finding ids are unique within each snapshot (the primary and every
  variant).
- The goldens (`tests/golden/`) change only when the findings do; regenerate them with
  `NIGHTWELL_UPDATE_GOLDEN=1` and read the diff.

## Docs to update

- `../domain/rule-files.md` when the format or the matching changes.
- The release-notes entry; the changelog in `packs/manifest.yaml` (step 4).
