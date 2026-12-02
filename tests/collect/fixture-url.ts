// The local fixture's connection string for live tests: NIGHTWELL_FIXTURE_DATABASE_URL, else the
// fixture's synthetic local default. Its one home, inside the directory the secret-scan allow-list
// covers (.gitleaks.toml).
export const FIXTURE_DATABASE_URL =
  process.env["NIGHTWELL_FIXTURE_DATABASE_URL"] ??
  "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
