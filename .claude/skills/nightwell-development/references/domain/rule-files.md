# Rule files

The constraints below are fixed (R2, R3, R4, R11). The format and the matcher vocabulary are confirmed by
the owner and defined once in `src/model/rule.ts`; `schema/rule-file.schema.json` and
`schema/pack-manifest.schema.json` are generated from it by `npm run schemas`. The loader and the matching
arrive with the engine; fact extraction and the closure are in `src/engine/`.

- Rules are data in the pack, never code. The pack is one manifest with one version, split into files by
  family.
- The engine offers a closed set of generic matcher kinds. A new kind is an ask-first item.
- Rules combine matchers with all / any / not only, and match by exact value, prefix or simple glob —
  never a free regular expression.
- Every rule cites at least one accepted source with the date read, records facts and copies no source
  text.
- Every rule fires on the fixture, and the fixture's manifest lists the exact rule ids expected on each
  entry.
- Rule text states what an object depends on and where that is defined, never a judgement.
- Rule ids are never reused; a retired or split rule names what replaces it (see `docs/stability.md`).

## Format

- A rule file has `schema_version: 1`, a `family` and `rules`. A rule has `id`, `title`, `area`,
  `category`, `severity`, `tie_kind`, `status` (`experimental`, `stable`, `deprecated`), `since`,
  `verified`, `component` (`name`, `licence`), `rationale`, `resolution`, `message`, `sources` (url and
  date read), an optional `applies_when` and `match`.
- A rule id matches `RULE_ID_PATTERN` (`db.<family>.<name>`, lower case). `tie_kind` is null exactly when
  the severity is `portable`.
- `match` and `applies_when` are matchers: `all`, `any` and `not` over the kinds `subject-kind`,
  `in-schema`, `calls-routine`, `references-relation`, `references-type`, `names-role`, `reads-setting`,
  `role-setting`, `extension`, `publication-member`, `privilege` and `exposed-schema`. `applies_when`
  uses the same kinds over database-wide facts.
- A value is `exact`, `prefix` or `glob`, each one string or a list of strings.
- The pack manifest has `schema_version: 1`, `pack_version`, `pack_format_version: 1`,
  `verified_against` (`cli`, `images`, `sdk`), `platform` (`managed_schemas`), `files` and a `changelog` of versions, each with the rule
  ids added and the rules retired with what replaces them.

## Facts

`extractFacts` (`src/engine/facts.ts`) turns a catalog snapshot into a `FactBase`: per subject a list of
facts (`kind`, `value`, `source`, `confidence`, `target`, `via`), an `exposed` flag, the database-wide
facts and the call edges. A fact kind is a matcher kind that tests a value. Values are `schema.name`;
an unquoted identifier is lower case, a quoted one keeps its case and loses its quotes.

| Subject                                       | Facts                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| policy                                        | `in-schema`, `references-relation` (its table), `names-role` (each role but `public`), expressions of `using` and `with_check` |
| column-default, column                        | expressions of the default or the generation; a column also `references-type` for a schema-qualified type                      |
| constraint                                    | `in-schema`, `references-relation` for a foreign key, expressions of the definition                                            |
| trigger                                       | `in-schema`, `references-relation` (its table), `calls-routine` (its function), expressions of the definition                  |
| table, view, materialized-view, foreign-table | `in-schema`, `privilege` as `role:PRIVILEGE`, `exposed` by schema; a view also expressions of its definition                   |
| function                                      | `in-schema`, `privilege` (`role:EXECUTE`), `exposed` by schema, expressions of the body                                        |
| grant, default-privilege                      | `names-role` (the grantee), `in-schema` (the object's schema, when there is one)                                               |
| role-setting, extension, publication-table    | `role-setting` and `names-role`; `extension` and `in-schema`; `publication-member` and `references-relation`                   |

Facts come from three places. A fact the catalog states outright (a field, a privilege row, a recorded
dependency) has source `catalog-dependency`. A name found in a token stream has source `token-stream`.
`transitive` is only given by the closure. A fact is unique per kind, value and source; the same fact
from two sources is kept twice so the strongest can be named.

Expressions are read from tokens: `a.b(` is `calls-routine`, `a.b` otherwise `references-relation`
(a name after `into`, `references` or `table` is a relation even before a column list), and
`current_setting(` with a kept string is `reads-setting`. Keywords count as names in a name position.
Redacted strings, numbers and comments give nothing. A bare name followed by `(` in a routine body
is a `calls-routine` candidate in each schema of the routine's `search_path`, and gives nothing when
the routine sets none.

## Confidence ladder

| Confidence | Where it comes from                                                                      |
| ---------- | ---------------------------------------------------------------------------------------- |
| `certain`  | The catalog, and deparsed expressions (policies, defaults, constraints, views, triggers) |
| `probable` | A stored routine body, which is text the engine reads but the catalog did not resolve    |
| `possible` | Dynamic SQL (target `dynamic`), and a bare name resolved through a `search_path`         |

## Skip rules

A subject is a user object. Skipped: anything in `pg_catalog` or `information_schema`; an object whose
`extension` is set (the `extension` subject itself stays); an object in a schema of the pack's
`platform.managed_schemas` (the analyzer has no other way to tell platform from user objects until the
platform inventory exists). Kept although the schema is managed: policies and triggers on a table there
(users add them) and `extension` subjects. Grants on objects in a managed schema are platform grants and
are skipped.

## Closure

`propagate` (`src/engine/closure.ts`) takes direct findings and the call edges. Every caller that
reaches a function with a direct finding, through any chain, gets a derived finding with source
`transitive`. A call edge names a function by schema and name, so overloads are not told apart. The path
runs from the caller down to the tied function. The confidence is the weakest along the chain and the
target is `dynamic` when the origin or any edge is. One derived finding is kept per rule and caller:
the strongest, then the shortest path, then the smaller path. A caller that has its own direct finding
for the rule gets none. Cycles end. The closure stops at a cap of derived findings (100 000) and reports
`capped`.
