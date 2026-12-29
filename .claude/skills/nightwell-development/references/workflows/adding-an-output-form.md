# Workflow: adding or changing an output form

For a new form of the report, or a change to what the HTML or Markdown form shows. What each form holds
and where its parts live is in `../domain/findings.md#the-report`; read it first.

## Preconditions

- ⚑ Ask first when the change adds a form (a `--format` value and an exported enumeration value), changes
  a flag or exit code, changes the exported API or a file format, or adds a production dependency.
- What the form's context executes or renders (markup, links, control syntax, mentions) is read from that
  format's own documentation at the time of use; what cannot be verified is recorded as unverified.

## Steps

1. Add the form to `OUTPUT_FORMATS` in `src/model/enumerations.ts`; `LISTING_FORMATS` and `PLAN_FORMATS`
   change only when the listings or `plan` take it too. Run `npm run schemas` and `npm run api-report`.
2. Write one renderer in `src/report/` and register it in `src/report/render.ts`. Build a document form
   from `documentOf` (`src/report/sections.ts`), so that sections, selection and wording stay shared; a new
   sentence goes in `src/report/wording.ts`.
3. Encode every value from outside the process for the form's context (R10). An encoder lives in
   `src/report/encode.ts` or in a module of its own beside it, never in two places.
4. Static files the form needs go in `data/report/`, which ships in the package; the page or file loads
   nothing. Extend `scripts/dev/package-smoke.sh` so that the installed package proves they are packed.
5. Update the flag's help in `src/cli/help.ts`.
6. Tests in `tests/report/` and `tests/cli/`: goldens (regenerate with `NIGHTWELL_UPDATE_GOLDEN=1` and
   read the diff), every string field of a report made hostile, links, the same bytes for the same report,
   and the canary proof in `tests/proofs/secrets.live.test.ts`.

## Verification

- `npm run verify` passes, `bash scripts/dev/package-smoke.sh` passes, and with Docker and the fixture
  started, `NIGHTWELL_LIVE=1 npx vitest run tests/proofs/secrets.live.test.ts` passes.

## Docs to update

- `../domain/findings.md`; `docs/stability.md` (the flag, what is stable); `docs/threat-model.md` (the
  form's controls, each with its test); `README.md`; the release-notes entry.
