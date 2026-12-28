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
  listed later (a requirement on a shim is also met by a variant of it listed earlier), a variant of an
  unknown shim or of itself, a missing file, an object twice in one shim or in two shims that are not
  variants of one another, a name whose shape does not fit its kind and a malformed rule id. A test checks
  that the answered rule ids are in the built-in pack.
- `src/shims/emit.ts` builds one shim's apply and removal script. It substitutes the placeholders of the
  shipped templates in one pass, so substituted text is never scanned again, and refuses an unknown one.
  Object names come from the index and are written as they stand. Their pattern lets none end a string or
  a statement, but does not exclude reserved words; a live test holds every shipped name to `quote_ident`.
- A name read from a scanned database is written only through `quoteIdentifier` in `src/shims/sql.ts`,
  and a column type only as its entry in the built-in list there; a column of another type is left out and
  returned by name. A key gets no constraint, and is returned, when it names a column that is left out or
  whose type the list marks as having no btree operator class, or has more than 32 columns. A system column
  name, a name over 63 bytes and a column given twice are refused.
- A shim without objects is generated: `data/shims/<id>.sql` holds its own guard, and
  `data/shims/<id>.table.sql` the statements written once for each table. It is not emitted for no table.
- A rule is listed in `answers` only when the shim answers every match of it except those the emitter
  returns in `omitted`.
- A change of an object's behaviour raises the shim's `version`.

## The shims

| Shim                 | Stage  | What it is                                                                       |
| -------------------- | ------ | -------------------------------------------------------------------------------- |
| `roles`              | before | Stand-in roles; `service_role` bypasses row security.                            |
| `roles-no-bypass`    | before | Variant of `roles` in which no role bypasses row security.                       |
| `auth-helpers`       | before | The four auth helper functions.                                                  |
| `extensions-schema`  | before | The empty schema `extensions`.                                                   |
| `auth-users`         | before | A stand-in `auth.users` table with the recorded columns.                         |
| `self-check`         | before | `nightwell_shim.self_check(claims_set)`, which reports breaches of the contract. |
| `no-bypass-policies` | after  | For `roles-no-bypass`: one policy for `service_role` on each table.              |

`extensions-schema` answers no rule on purpose, although `db.ext.schema-qualified-call` exists: the schema
is empty, and whether the target offers the extension behind a reference is not known.

`auth-users` answers `db.auth.users-foreign-key` with a primary key on `id` and a unique constraint for
each other referenced set of columns that can have one. A set gets none when one of its columns was left
out, a type cannot be unique or it has over 32 columns; a foreign key to such a set is named in the output
and its finding is not marked covered (that marking arrives with selection).

Under `roles`, `service_role` bypasses row security, so `self_check` always reports that for a correct
service session. The header of `data/shims/self-check.sql` states what it checks and what it does not.

## Guard and marker

- Each object a script creates carries the comment `nightwell-shim:<id>:<version>`.
- Each script is one transaction and starts with its guard.
- Apply refuses, changing nothing, when an object it creates exists without its marker. It runs twice
  without error, except `auth-users`, which refuses while its table exists.
- Removal refuses, changing nothing, when an object is not the shim's own, something depends on one or a
  stand-in table holds rows. It names each foreign object and dependent, but only the first table found
  holding rows, and looks at rows only once the rest is clear. It drops in reverse creation order and
  never cascades.
- A membership in a shim's role, or one that such a role holds in a role outside the shim, is a dependent,
  the one of the role running the script included. Memberships between the shim's own roles are not.
- The guard of `no-bypass-policies` refuses a policy of its name without its marker, and drops its own.
- The scripts are run as a superuser.
- PostgreSQL does not track calls inside function bodies held as text, so removal does not list them.

## Contract of the helpers

The application connects as the login role for user traffic and, in each transaction, switches to
`anon` or `authenticated` and sets the verified claims with a transaction-local
`set_config('request.jwt.claims', ...)`. The database does not check the claims. The settings
`request.jwt.claim` and `request.jwt.claim.<name>` must be unset: the helpers read them first and they win
over the claims document. The header of
`data/shims/auth-helpers.sql` is the full wording.
