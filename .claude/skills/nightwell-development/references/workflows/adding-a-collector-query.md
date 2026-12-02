# Workflow: adding a collector query

Draft: to be finalised in Phase 2 commit 10, once the collector and its proofs are complete.

For any new or changed file under `queries/`, or any change to the collector's statement set. The
rule that governs it is R1 in `../conventions.md`.

## Preconditions

- ⚑ Ask first: the collector's relation and function allow-lists and its deny-list are ask-first items,
  and so is any new relation or function a query reads. Propose the exact relation, columns and
  function signatures to the owner before writing the query.
- A relation outside the system catalogs is read only after the pre-check of R1 shows it is the
  expected platform table and that row security would not run for the scanner.
- Search for an existing query that already returns the columns (`../recipes.md`).

## Steps

1. Write the query as one `SELECT` under `queries/`: schema-qualified names, enumerated columns, a total
   order, a minimum server version, paginated when the result can be large.
2. Add the relation with its columns, or the function with its signature, to the allow-list data. Never
   a class or a wildcard entry; the deny-list holds regardless.
3. Run `npm run verify`: `check-queries` proves with the PostgreSQL parser that the query has no
   locking clause, no `INTO`, no data-modifying part and only allow-listed names.
4. Add the coverage entry for the query and map each non-complete status to a named gap, never an empty
   result.
5. Extend the snapshot model in `src/model/snapshot.ts` if the query adds data, and keep every array
   sorted canonically. Everything stored passes the default-deny redaction of R9.

## Verification

- `npm run verify` passes; the live collector tests pass against the fixture on PostgreSQL 17.
- The server's statement log still equals exactly the fixed statement set.

## Docs to update

- `docs/threat-model.md` for the collector; `../domain/findings.md` for the snapshot.
- The release-notes entry.
