# Compatibility shims

A shim is shipped SQL that stands in for something the platform provides, so that existing SQL stays
valid on stock PostgreSQL. It authenticates nobody, stores no file and delivers no message. The scope is
in `ROADMAP.md`, Phase 6; each script's header states its own contract, limits and sources.

## Format

- `data/shims/index.yaml` (`schema/shim-index.schema.json`) lists the shims in apply order: `id`,
  `version`, `title`, `stage`, `requires`, `variant_of`, `answers` (rule ids) and `objects`, the objects
  the shim creates in creation order.
- `data/shims/<id>.sql` holds the header, as SQL comments, then the body. `data/shims/guard.apply.sql` and
  `data/shims/guard.remove.sql` are shared by every shim.
- `src/shims/load.ts` reads and checks them. It refuses a duplicate id, a requirement that is unknown or
  listed later, a variant of an unknown shim or of itself, a missing file, an object twice in one shim or
  in two shims that are not variants of one another, a name whose shape does not fit its kind and a
  malformed rule id. A test checks that the answered rule ids are in the built-in pack.
- `src/shims/emit.ts` builds one shim's apply and removal script. It substitutes only `@objects@` and
  `@id@`; object names come from the index and are written as they stand. Their pattern lets none end a
  string or a statement, but does not exclude reserved words; a live test holds every shipped name to
  `quote_ident`.
- A rule is listed in `answers` only when the shim answers every match of it.
- A change of an object's behaviour raises the shim's `version`.

## Guard and marker

- Each object a script creates carries the comment `nightwell-shim:<id>:<version>`.
- Each script is one transaction and starts with its guard.
- Apply refuses, changing nothing, when an object it creates exists without its marker. It runs twice
  without error.
- Removal refuses, changing nothing, when an object is not the shim's own, something depends on one or a
  stand-in table holds rows, and names each. It drops in reverse creation order and never cascades.
- A membership in a shim's role, or one that such a role holds in a role outside the shim, is a dependent,
  the one of the role running the script included. Memberships between the shim's own roles are not.
- PostgreSQL does not track calls inside function bodies held as text, so removal does not list them.

## Contract of the helpers

The application connects as the login role for user traffic and, in each transaction, switches to
`anon` or `authenticated` and sets the verified claims with a transaction-local
`set_config('request.jwt.claims', ...)`. The database does not check the claims. The settings
`request.jwt.claim` and `request.jwt.claim.<name>` must be unset: the helpers read them first and they win
over the claims document. The header of
`data/shims/auth-helpers.sql` is the full wording.
