# Workflow: adding or changing a shim

For any change to a shim in `data/shims/`: a new shim or a changed object, header or guard. The
format and the guard are in `../domain/shims.md`; read it first.

## Preconditions

- ⚑ Ask first when the change sets or changes what a shim's SQL does: shim SQL semantics are an
  ask-first item.
- A public source from the accepted hosts shows what the shim stands in for (R3). It is read at the time
  of use; what cannot be verified is recorded as unverified. Adapted code needs a licence that permits
  it, and its notice.

## Steps

1. Search `data/shims/index.yaml` for a shim that already creates the object.
2. Write `data/shims/<id>.sql`: the header (what it stands in for, a `Grants` line naming every grant and
   its roles, contract, what it does not do, how it was tested, source and licence), then the body. The
   body runs twice without error (or refuses, as `auth-users` does) and adds no marker comment: the emitter
   adds them, except in the per-table statements of a shim without objects. The header says to run the
   script as a superuser. A function sets an
   empty `search_path` and runs with the caller's rights.
3. Add the entry to the index, after the shims it requires, with its objects in creation order. Raise
   `version` when an object's behaviour changes.
4. Add the expected statement kinds to `tests/shims/emit.test.ts`, regenerate its goldens with
   `NIGHTWELL_UPDATE_GOLDEN=1` and read the diff. Add the shim's cases to `tests/shims/shims.live.test.ts`.

## Verification

- `npm run verify` passes, and with Docker and the fixture started,
  `NIGHTWELL_LIVE=1 npx vitest run tests/shims tests/fixture/portability.live.test.ts` passes.

## Docs to update

- `../domain/shims.md` when the format, the guard or the contract changes, and its section on the
  portability proof when what the proof covers changes.
- `THIRD_PARTY_NOTICES.md` when code is adapted; the release-notes entry.
