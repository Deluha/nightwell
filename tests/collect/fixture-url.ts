// The local fixture's connection strings for live tests, their one home, inside the directory the
// secret-scan allow-list covers (.gitleaks.toml). Each is an environment override, else the
// fixture's synthetic local default: the database, and the transaction-mode pooler that
// `npm run fixture:start -- --with-pooler` adds (user postgres.<tenant>, the fixture's own tenant).
export const FIXTURE_DATABASE_URL =
  process.env["NIGHTWELL_FIXTURE_DATABASE_URL"] ??
  "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

export const FIXTURE_POOLER_URL =
  process.env["NIGHTWELL_FIXTURE_POOLER_URL"] ??
  "postgresql://postgres.pooler-dev:postgres@127.0.0.1:54329/postgres";
