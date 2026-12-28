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

## Adapted SQL: supabase/postgres

The statements of the shim `extensions-schema` (`data/shims/extensions-schema.sql`) are adapted from
`migrations/db/init-scripts/00000000000000-initial-schema.sql` of supabase/postgres, and the role names and
attributes of `data/shims/roles.sql` and `data/shims/roles-no-bypass.sql` follow it.

```text
The PostgreSQL License

Copyright (c) 2020, Supabase

Permission to use, copy, modify, and distribute this software and its documentation for any purpose, without fee, and without a written agreement is hereby granted, provided that the above copyright notice and this paragraph and the following two paragraphs appear in all copies.

IN NO EVENT SHALL Supabase BE LIABLE TO ANY PARTY FOR DIRECT, INDIRECT, SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE AND ITS DOCUMENTATION, EVEN IF Supabase HAS BEEN ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

Supabase SPECIFICALLY DISCLAIMS ANY WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE. THE SOFTWARE PROVIDED HEREUNDER IS ON AN "AS IS" BASIS, AND Supabase HAS NO OBLIGATIONS TO PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.
```

## Adapted SQL: supabase/auth

The shim `auth-helpers` (`data/shims/auth-helpers.sql`) is adapted from two migrations of supabase/auth.

```text
MIT License

Copyright (c) 2021-2025 Supabase <support@supabase.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
