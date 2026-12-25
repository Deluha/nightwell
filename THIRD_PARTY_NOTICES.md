# Third-party notices

Nightwell bundles its runtime dependencies into the published package. Each bundled component is
listed here with its version, its licence and its copyright notice.

| Component                          | Version | Licence      | Copyright                                                                |
| ---------------------------------- | ------- | ------------ | ------------------------------------------------------------------------ |
| @babel/helper-string-parser        | 8.1.8   | MIT          | Copyright (c) 2014-present Sebastian McKenzie and other contributors     |
| @babel/helper-validator-identifier | 8.1.8   | MIT          | Copyright (c) 2014-present Sebastian McKenzie and other contributors     |
| @babel/parser                      | 8.1.3   | MIT          | Copyright (C) 2012-2014 by various contributors (see AUTHORS)            |
| @babel/types                       | 8.1.8   | MIT          | Copyright (c) 2014-present Sebastian McKenzie and other contributors     |
| pg                                 | 8.23.1  | MIT          | Copyright (c) 2010 - 2021 Brian Carlson                                  |
| pg-cloudflare                      | 1.4.1   | MIT          | Copyright (c) 2010 - 2021 Brian Carlson                                  |
| pg-connection-string               | 2.14.1  | MIT          | Copyright (c) 2014 Iced Development                                      |
| pg-int8                            | 1.0.1   | ISC          | Copyright © 2017, Charmander                                             |
| pg-pool                            | 3.14.0  | MIT          | Copyright (c) 2017 Brian M. Carlson                                      |
| pg-protocol                        | 1.16.1  | MIT          | Copyright (c) 2010 - 2021 Brian Carlson                                  |
| pg-types                           | 2.2.0   | MIT          | Brian M. Carlson (author named in the package; it ships no licence file) |
| pgpass                             | 1.0.5   | MIT          | Hannes Hörl (author named in the package; it ships no licence file)      |
| postgres-array                     | 2.0.0   | MIT          | Copyright (c) Ben Drucker                                                |
| postgres-bytea                     | 1.0.1   | MIT          | Copyright (c) Ben Drucker                                                |
| postgres-date                      | 1.0.7   | MIT          | Copyright (c) Ben Drucker                                                |
| postgres-interval                  | 1.2.0   | MIT          | Copyright (c) Ben Drucker                                                |
| smol-toml                          | 1.9.1   | BSD-3-Clause | Copyright (c) Squirrel Chat et al.                                       |
| split2                             | 4.2.0   | ISC          | Copyright (c) 2014-2018, Matteo Collina                                  |
| xtend                              | 4.0.2   | MIT          | Copyright (c) 2012-2014 Raynos                                           |
| yaml                               | 2.9.1   | ISC          | Copyright Eemeli Aro                                                     |

`@babel/parser` reads JavaScript and TypeScript source; the other `@babel` rows are its dependencies.
`pg` is the PostgreSQL client; the rows from `pg-cloudflare` to `xtend` are its dependencies.
`pg-cloudflare` is optional and used only on a runtime that is not Node.js. `smol-toml` reads TOML files of a scanned
project and has no dependencies. `yaml` reads the rule pack
and has no dependencies.

SQL adapted from a Supabase repository, where the demo project or a shim uses any, carries a header
naming its source and licence in the file itself.
