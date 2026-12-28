-- Nightwell shim: extensions-schema (a schema for extensions).
--
-- Stands in for: the schema extensions of the Supabase Postgres image.
--
-- Grants: usage on schema extensions to anon, authenticated and service_role.
--
-- Contract:
--   Install the extensions your schema needs into it before the schema is loaded.
--
-- Does not do:
--   It authenticates nobody, stores no file and delivers no message.
--   The schema is empty: it installs no extension, and whether the target offers the extension
--   behind a reference is not known.
--
-- Tested:
--   Run as a superuser.
--   Run with: psql -v ON_ERROR_STOP=1 -f <file>
--   Tested as a superuser on PostgreSQL 17 only.
--
-- Source and licence:
--   Follows supabase/postgres, migrations/db/init-scripts/00000000000000-initial-schema.sql at
--   commit de0f94339d4e9d0622932c3a057233c687303f5e, read 2026-12-28 (PostgreSQL License,
--   Copyright (c) 2020, Supabase). The schema's owner is Nightwell's.

create schema if not exists extensions authorization nightwell_shim_owner;
grant usage on schema extensions to anon, authenticated, service_role;
