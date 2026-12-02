# Workflow: adding or changing a rule

Draft: to be finalised in Phase 2 commit 10, once the first rule families exist.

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
2. Write the rule in the family file under `packs/`: id (`db.<family>.<name>`, never reused), title,
   area, category, severity, tie kind, status `experimental`, `since` (the pack version it arrives in),
   `verified`, component and licence, rationale, resolution, message, sources with the date read, and the
   matcher. The message states facts and uses only `{subject}` and `{matched}` (R11).
3. Add the id to the `added` list of the changelog version in `packs/manifest.yaml`, and to the
   manifest's `files` when the file is new. A retired rule moves to `retired` with what replaces it.
4. Add the rule id to the fixture manifest entries it must fire on, and to no other entry.
5. Load the pack: `loadRulePack()` names the file and rule id of any failed check.

## Verification

- `npm run verify` passes, including the rule tests and `check-rules` once it exists.
- The findings on each fixture manifest entry equal the rule ids it lists.

## Docs to update

- `../domain/rule-files.md` when the format or the matching changes.
- The release-notes entry.
