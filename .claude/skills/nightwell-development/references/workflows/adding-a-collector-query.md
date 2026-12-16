# Workflow: adding a collector query

For any new or changed file under `queries/`, or any change to the collector's statement set. The rule
that governs it is R1 in `../conventions.md`.

## Preconditions

- ⚑ Ask first: the collector's relation and function allow-lists and its deny-list are ask-first items,
  and so is any new relation or function a query reads. Propose the exact relation, columns and
  function signatures to the owner before writing the query.
- A relation outside the system catalogs is read only after the pre-check of R1 shows it is the
  expected platform table and that row security would not run for the scanner.
- Search for an existing query that already returns the columns (`../recipes.md`).

## Steps

1. Write the query as one `SELECT` in `queries/<name>.sql`, with the header the loader reads
   (`src/collect/queries.ts`), one `-- key: value` line each and a blank line after: `query` (the file
   name), `purpose`, `min-server-version`, `page` (`keyset` or `single`), `deparse` (`true` or `false`)
   and, where it takes one, `params` (`role-names`, `required-relation` for the `relation-check` query, or
   `field-cap` for a query that bounds free-text columns with `octet_length`; a keyset query takes the cap as `$3`, after the page key `$1` and size `$2`, a single-page one as `$1`). A query that reads a
   relation outside `pg_catalog` also carries `requires: <schema>.<relation> (<column>, ...)`, naming every
   column it reads, and `params: field-cap`; the collector sends `relation-check` first and records a gap without reading the
   relation when the check fails (the check accepts only a plain table with no inheritance children or
   partitions); write the read as `from only <schema>.<relation>`. No other key is accepted.
2. Keyset rules: the first column is `page_key`, a `pg_catalog.int8` taken from an object identifier; the
   inner select keeps keys `> $1::pg_catalog.oid` and takes `limit $2::pg_catalog.int4`; the outer select
   orders by `page_key` first, then by every column that makes the order total. A key that can have no rows
   (an empty ACL, a table without columns) is left out of the page, because the read ends only at a page
   with no rows. A `deparse: true` query runs last, in pages of 200.
   2a. Cap every free-text column (R10): header `params: field-cap`; compute a deparse function once (`cross join lateral (select <function>(...) as x offset 0) d`; without `offset 0` the planner inlines the subquery and calls the function once per use); send `case when pg_catalog.octet_length(d.x) <= $3::pg_catalog.int4 then d.x end` (`$1` on a single-page query); for an array column cap each element and the total: in a lateral subquery `unnest(...) with ordinality`, keep an element only if its own `octet_length` is within the cap and `sum(octet_length(e.x)) over (order by octet_length(e.x), e.ord)` (a running total in ascending size, so a small element survives a large sibling) is within it, and emit the kept ones `order by ord`; `over_cap` is true when the total `octet_length` of the source elements exceeds that of the kept ones (a dropped element is never empty; avoid the quadratic `x <> all (kept)`); the cap applies per row, so a query that reads one row per role and database bounds each row on its own; add `coalesce(octet_length(...) > $3::pg_catalog.int4 or ..., false) as over_cap`. The collector passes `MAX_INPUT_BYTES`, never a literal. In `src/collect/snapshot.ts` call `capped(query, row)` for the row so the query reads `limit-exceeded`; a row whose name is the capped field is left out (`kept`).
3. Write schema-qualified names, enumerated columns, `alias.column`, a total order and no `*`. Add each
   relation with its columns, and each function with its signature, to `queries/allow-list.json`; never a
   class or a wildcard entry. A value function such as `current_user` needs a `value_functions` entry. The deny-list holds regardless.
4. Run `node scripts/check-queries.ts`, then `npm run verify`: `check-queries` proves with the PostgreSQL
   parser that the query has exactly one `SELECT`, no locking clause, `INTO` or data-modifying part, and
   only allow-listed names.
5. The collector records one coverage entry per query and maps each non-complete status to a named gap
   (`src/collect/collect.ts`), never an empty result.
6. Extend the snapshot model in `src/model/snapshot.ts` and the build in `src/collect/snapshot.ts` if the
   query adds data, keep every array sorted canonically, and pass everything stored through the
   default-deny redaction of R9. When the model changes, run `npm run schemas` and regenerate the primary
   snapshot with `npm run snapshot:fixture`; read both diffs.

## Verification

- `npm run verify` passes; `NIGHTWELL_LIVE=1 npx vitest run .live.test.ts` passes on PostgreSQL 17,
  including the collector tests and the proofs in `tests/proofs/`.
- The server's statement log still equals exactly the fixed statement set and the shipped query files
  (`tests/proofs/scan.live.test.ts`), the scan leaves the catalogs unchanged, and no canary appears in
  any output (`tests/proofs/secrets.live.test.ts`).

## Docs to update

- `docs/threat-model.md` for the collector and its controls; `../domain/findings.md` for the snapshot.
- The release-notes entry.
