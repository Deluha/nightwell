# Stability policy

## The public contract

- The command-line interface: commands, flags and exit codes.
- The file formats: report, catalog snapshot, rule pack, gate baseline and configuration file. Each
  carries its own schema version.
- Finding ids and rule ids.
- The exported API. It is pinned by `docs/api-report.d.ts`, and a change to that report is reviewed as an
  API change.

Everything else — module layout, internal functions, message wording, the order of unordered output —
may change in any release.

## Commands and flags

| Command                 | Does                                                    | Flags                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audit`                 | Scans a database or reads a snapshot; writes the report | `--db`, `--snapshot`, `--ssl-ca`, `--tls-no-verify`, `--exposed-schemas`, `--label`, `--timeout`, `--allow-gaps`, `--format`, `--out`, `--force`, `--quiet`, `--verbose`, `--color`, `--no-color` |
| `snapshot --out <file>` | Scans a database; writes the redacted catalog snapshot  | `--db`, `--ssl-ca`, `--tls-no-verify`, `--timeout`, `--allow-gaps`, `--out`, `--force`, `--quiet`, `--verbose`                                                                                    |
| `render <report.json>`  | Writes a saved report in another form, without scanning | `--allow-gaps`, `--format`, `--out`, `--force`, `--quiet`, `--verbose`, `--color`, `--no-color`                                                                                                   |

- `--format` is `terminal` or `json`. The default is `terminal` when standard output is a terminal and
  `--out` is not given, and `json` otherwise. The JSON report is the canonical form.
- `--out <file>` writes a new file with mode 600 and never overwrites one. `--force` replaces an existing
  regular file atomically; a symbolic link is never replaced or followed.
- Results go to standard output; everything else goes to standard error. `--quiet` leaves only errors on
  standard error; `--verbose` adds progress lines and lists every subject in the terminal summary.
- Colour is on when standard output is a terminal and neither `NO_COLOR` (non-empty) nor `TERM=dumb` is
  set; `FORCE_COLOR` (non-empty, not `0`) turns it on. `--color` and `--no-color` override all of that, the
  last one given wins, and colour never goes into a file.
- `--ssl-ca <file>` names a PEM file with the certificate authority to trust; a file with no PEM
  certificate is a configuration error (exit 2). `--tls-no-verify` turns certificate verification off,
  prints a warning on standard error that `--quiet` keeps (not printed when the scan is refused before
  connecting), and is refused for a hosted platform host. Neither is accepted with `--snapshot` or by
  `render`, and either is refused (exit 2) for a connection that does not use TLS. The snapshot header
  and the report carry `tls` (`verified`, `unverified` or `none`).
- The snapshot header and the report carry `connecting_role`, four booleans (`superuser`, `bypass_rls`,
  `owns_user_tables`, `can_write`) and no role name. When any is true the terminal summary warns and one
  line on standard error does too, which `--quiet` keeps. The exported API gains `RolePosture` and
  `AuditReport.connecting_role`. `sql/scanner-role.sql` ships with the package.
- The report carries `platform` (`deployment`, `basis`, `inventory`); the snapshot carries its inputs
  (`header.platform_host`, `platform_migrations`), not the derived value. The pack gains the platform
  inventory (`inventory_format_version: 1`). The exported API gains `DEPLOYMENTS`, `INVENTORY_STATES`,
  `DEPLOYMENT_BASES`, the types `Deployment`, `DeploymentBasis`, `InventoryState`, `PlatformReport`,
  `PlatformInventory` and `PlatformFingerprint`, `AuditReport.platform` and `RulePack.inventories`.
  `PackManifest.platform.signature` and `PackManifest.platform.tooling_schemas` are required fields
  of the pack manifest format.
- The pack manifest's `platform.hosted_reference` is a required field: `none`, or the date
  (`YYYY-MM-DD`) of the hosted-project snapshot the rules were checked against. The report's
  `platform` carries it as `hosted_reference`, and `PlatformReport` and `PackManifest.platform` gain
  it.

## Exit codes

| Code | Meaning                                                                                     |
| ---- | ------------------------------------------------------------------------------------------- |
| 0    | The command finished, whatever the scan found                                               |
| 2    | A usage or configuration error, including an input file that fails its schema               |
| 3    | A connection or runtime error, including a scan that passes its deadline                    |
| 4    | Coverage is incomplete; `--allow-gaps` on `audit`, `snapshot` or `render` turns this into 0 |

When more than one applies, the order is 2, 3, then 4.

## Versions

- During 0.x, a breaking change ships only in a minor version and is listed under "Breaking" in the
  release notes.
- A patch release may add rules and correct false positives or false negatives. It never changes an
  existing rule's id or severity.
- A deprecation warns on standard error for one minor version before removal.
- Rule ids are never reused. A retired or split rule names what replaces it.

## Supported runtimes

Node.js 22, 24 and 26. The binary checks the version before it does anything else.

## Scanned servers

PostgreSQL 15 and 17 are tested. PostgreSQL 14 and 16 are accepted and reported as untested.
