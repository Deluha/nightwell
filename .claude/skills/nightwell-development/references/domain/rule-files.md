# Rule files

The constraints below are fixed (R2, R3, R4, R11). The format and the matcher vocabulary are confirmed by
the owner and defined once in `src/model/rule.ts`; `schema/rule-file.schema.json` and
`schema/pack-manifest.schema.json` are generated from it by `npm run schemas`. The loader arrives with
the engine.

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
  `verified_against` (`cli`, `images`, `sdk`), `files` and a `changelog` of versions, each with the rule
  ids added and the rules retired with what replaces them.
