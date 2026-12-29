# Compatibility shims

A shim is shipped SQL that stands in for something the platform provides, so that existing SQL stays
valid on stock PostgreSQL. It authenticates nobody, stores no file and delivers no message. The scope is
in `ROADMAP.md`, Phase 6; each script's header states its own contract, limits and sources.

## Format

- `data/shims/index.yaml` (`schema/shim-index.schema.json`) lists the shims in apply order: `id`,
  `version`, `title`, `stage`, `requires`, `variant_of`, `answers` (rule ids), optionally `asked_by` (rule
  ids that select the shim without the shim answering them) and `objects`, the objects the shim creates in
  creation order.
- `data/shims/<id>.sql` holds the header, as SQL comments, then the body. `data/shims/guard.apply.sql` and
  `data/shims/guard.remove.sql` are shared by every shim.
- `src/shims/load.ts` reads and checks them. It refuses a duplicate id, a requirement that is unknown or
  listed later (a requirement on a shim is also met by a variant of it listed earlier), a variant of an
  unknown shim or of itself, a missing file, an object twice in one shim or in two shims that are not
  variants of one another, a name whose shape does not fit its kind and a malformed rule id. A test checks
  that the ids in `answers` and `asked_by` are in the built-in pack.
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

`extensions-schema` answers no rule on purpose: the schema is empty, and whether the target offers the
extension behind a reference is not known. It lists `db.ext.schema-qualified-call` in `asked_by`, so a
column type, or a function body that calls into it, is enough to select it.

`auth-users` answers `db.auth.users-foreign-key` with a primary key on `id` and a unique constraint for
each other referenced set of columns that can have one. A set gets none when one of its columns was left
out, a type cannot be unique or it has over 32 columns; a foreign key to such a set is named in the output
and its finding is not marked covered.

Under `roles`, `service_role` bypasses row security, so `self_check` always reports that for a correct
service session. The header of `data/shims/self-check.sql` states what it checks and what it does not.

## Selection and output

`nightwell shims` writes the shims one database needs. `src/shims/select.ts` chooses them from the snapshot
and the report, `src/shims/write-plan.ts` lists the files; neither holds a name of the platform (R2).

- A shim is selected when a finding's rule is in its `answers` or `asked_by`, when an object outside the
  managed schemas has a recorded dependency on one of its objects (a column counts as its table), or, for a
  shim that lists a schema, on an object of that schema that no shim lists. A suppressed finding still
  selects: a suppression changes a report, not what the SQL needs.
- `requires` is closed over. With `--no-bypass-role` a variant replaces its original and the after-schema
  shims that require the variant join, unless there is nothing for them to cover; without the flag neither
  is selected. `self-check` joins when anything is selected.
- The stand-in user table gets the columns that objects outside the managed schemas depend on and a key for
  each foreign key of theirs; a foreign key without a column list means `id`. The policies of the variant go
  to every table outside the managed schemas with row security enabled, extension tables apart.
- A foreign key to the user table from a table in a managed schema gets no key in the stand-in. What is said
  of it depends on how the platform inventory compared, as the report records it:
  - matched: the analysis reports a key of a table the inventory does not list, and it is listed as
    `managed-schema`;
  - differs: the same, and the line on standard error says the table may be the platform's, since a newer
    platform may have tables the inventory lacks. The index file does not say so;
  - none: the analysis cannot tell the user's tables from the platform's, so no such key is listed. One line
    on standard error counts the keys that were not assessed. The index file does not hold the count.
- A finding carries `shim` when its rule is answered, under the original's id also with the variant. A
  finding on a foreign key to the user table carries it only when the key was created. It carries none:
  - on an object in a managed schema. Objects a user put there are left unmarked too, a limit on the safe
    side;
  - on a policy or a default privilege that needs a role of the platform: one that
    `db.roles.grant-to-platform-role` names or that the matched or differing inventory lists, apart from the
    roles a shim creates and PostgreSQL's `public` and `postgres`. A role of the user's own does not count;
  - on an object with a recorded dependency on an object of a managed schema that no shim creates. In a
    schema that a shim creates empty, an extension's objects and types are left to the extension, and only a
    table or function that the snapshot records as belonging to no extension counts.
- Columns and keys left out are listed with their reason in the index file and on standard error: a type that
  is not built in or not recorded, a name no script can hold, a definition that cannot be read, a key over a
  column left out or with more than 32 columns, a key of a table in a managed schema. A table name that
  cannot be written refuses the run (exit 2).
- Files are `NN-<id>.apply.sql`, `NN-<id>.remove.sql`, `NN` the position in the shipped index, so it does not
  change between selections, and an index file (`schema/shim-output.schema.json`). A script of an earlier
  selection that a run would leave beside the new ones refuses the run, also with `--force`.
- Limit: a function body held as text records no dependency. A table or column that only such a body reads
  selects no shim and gets no column in the stand-in user table, and a finding on the function keeps its
  `shim` although the body needs an object no shim creates; where no rule matches the body either, there is
  no finding. `shims` says so on standard error on every run without `--quiet`.
- Limit: a column of the user table counts as the table, so an object that depends on a column the stand-in
  leaves out keeps its `shim`; the column is listed as left out.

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
- `no-bypass-policies` skips a table that does not exist when it runs, with a warning that names it: the
  table stays closed to `service_role` until the script is applied again. Any other failure, such as a
  relation of that name that takes no policy, rolls back the whole script.
- The scripts are run as a superuser.
- PostgreSQL does not track calls inside function bodies held as text, so removal does not list them.

## Shims on the target

`recogniseShims` (`src/shims/recognise.ts`, pure) reads which shims a scanned database already carries. It
takes every name from the shim index (R2). An installed variant carries `variant_of` in the report, so a
reader of the report needs no shim files.

- An object is a shim's only when its whole comment is a marker (`nightwell-shim:<id>:<version>`, the id at
  most 64 characters, the version at most 6 digits) **and** the shipped index lists that object under that
  id. Any other marker is ignored and the object is reported like any other. The query sends no other
  comment text.
- Comments on roles are not read. The stand-in roles a shim lists count only when a marked schema that the
  same shim lists is present.
- Where every schema and role of the platform signature is present, recognition takes nothing away: no shim
  creates them all, so the database is the platform, and no marker changes its deployment or findings.
- Hidden-object risk: whoever can set comments on a database's objects can take the objects the shim index
  names, and only those, out of the findings where the platform itself is absent.
- Elsewhere recognised schemas and roles are subtracted before the platform fingerprint is counted, and
  recognised objects, their columns and constraints, and grants on them give no finding. The user's findings
  stay, with `shim`.
- A shim is installed when an object it lists is recognised; its version is the oldest of its markers. A
  shim that lists no object (`no-bypass-policies`) is never recognised: its policies are reported as the
  user's, and as dependents of the stand-in role they are written for.
- Dependents are the user's: a recorded dependency on a recognised object; what stands in a recognised schema,
  default privileges there included; a constraint on a stand-in table other than its primary key, not-null and
  `users_key_<n>` constraints; a publication of a stand-in table or schema; an event trigger on a shim function;
  policies to, grants and default privileges for or by, user mappings for, publications and objects owned by a
  stand-in role; a role that is a member of a stand-in role or has one as member; and, as a body held as text
  records no dependency, a function whose body names a recognised table or function. A column whose printed type
  is in a recognised schema, or is a recognised table's row type, or an array of either, is one too.
- A sequence in a shim's schema, or owned by a stand-in role, has no subject kind: it holds the shim `in-use`
  without being listed. So does a column of the user's whose type is in one shim's schema, or is a shim table's
  row type, added to another shim's table: it is not listed because it counts as the shim's own object.
- The state is `outdated` when the shipped version is newer, whatever the dependents; else `in-use` with a
  dependent, when a schema, function or table its index entry lists stands without its own marker (another shim's or
  a variant's does not count, as in the removal script; role comments are not read), when another installed shim
  requires it, directly or through shims that are not installed (a variant counts as what it stands in for), or when
  a query that the dependents are read from is incomplete; else `removable`. A required shim can be `in-use` with no
  dependent listed; the report names no requiring shim, the index's `requires` does.
- Not in the snapshot, so `removable` can stand although the removal script refuses: rows in a stand-in table;
  an index, extended statistic or column-owned sequence on it that stands outside a shim's schema; an index or
  an aggregate that uses a shim function; operators, collations and other objects without a list in a shim's
  schema (a type there too, unless a column has it); a stand-in role's grants on, or ownership of, what the
  snapshot does not list (types, languages, foreign servers, large objects, other databases); tables that
  inherit from the stand-in table, tables created `of` its row type, and composite types with a field of it.
- Limit: a function body is the only text read for names. What only dynamic SQL, a scheduled command or
  the application names is not listed, so `removable` says no recorded or read dependent, not that
  removal is safe for the application. The removal script's own guard still applies.

## The portability proof

`tests/fixture/portability.live.test.ts` applies the fixture's shims to stock PostgreSQL 17, loads the
non-managed schemas and runs one table of policy cases on both databases. Its claim is "policies on user
tables outside managed schemas": those cases decide the same on both. Limits:

- One demo project, PostgreSQL 17, and the roles `anon`, `authenticated` and `service_role`.
- Nothing about managed schemas, about services (authentication, storage, delivery) or about function bodies.
- A table that does not load has no policy to compare. A write that fires a trigger which needs a platform
  function fails on the target although its policy would allow it.
- Catalog comparisons see objects, the grants `pg_dumpall` writes and memberships; database-level grants of
  `postgres` are not in that dump.
- A plpgsql body that reads `auth.users` loads and fails when called, with no finding.
- A policy that needs `storage.buckets` fails to load, and its finding does not name that table.
- A partition's own row security gets no `no-bypass-policies` policy, since the snapshot rolls partitions up
  to their root: under `roles-no-bypass` the service role reads the rows through the partitioned table, and
  none from the partition itself.

The test compares what fails to load with what the report says no shim covers. It derives what it expects
from the pack, the shim index and the findings, never from a list of objects:

- A rule that matches only on settings read cannot block creation: a setting is read when the expression or
  body runs.
- A finding read from a function body held as text does not block the load, because `pg_dump` turns
  `check_function_bodies` off. The report still names the tie.
- An object that needs a reported object which was not created is a dependent, a reported foreign server
  (which a schema dump does not hold) included.
- `alter default privileges` set for a platform role and granted to no API role is the platform's own: its
  image's initial schema sets defaults in `public` for `supabase_admin`
  ([source](https://github.com/supabase/postgres/blob/de0f94339d4e9d0622932c3a057233c687303f5e/migrations/db/init-scripts/00000000000000-initial-schema.sql),
  read 2026-12-28). Nightwell does not report it, and the statement fails on a stock server.

## Contract of the helpers

The application connects as the login role for user traffic and, in each transaction, switches to
`anon` or `authenticated` and sets the verified claims with a transaction-local
`set_config('request.jwt.claims', ...)`. The database does not check the claims. The settings
`request.jwt.claim` and `request.jwt.claim.<name>` must be unset: the helpers read them first and they win
over the claims document. The header of
`data/shims/auth-helpers.sql` is the full wording.
