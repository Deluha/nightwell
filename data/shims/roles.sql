-- Nightwell shim: roles (stand-in roles).
--
-- Stands in for: the roles anon, authenticated and service_role of the Supabase Postgres image.
--
-- Grants: anon and authenticated to nightwell_user_login; service_role to nightwell_service_login; usage on schema nightwell_shim to anon, authenticated, service_role, nightwell_user_login and nightwell_service_login.
--
-- Contract:
--   anon, authenticated and service_role cannot log in; service_role bypasses row security.
--   The login roles have no password: set one before they are used.
--   User traffic uses nightwell_user_login only. It can switch to anon and authenticated, and
--   does not inherit them. Service traffic uses nightwell_service_login, which can switch to
--   service_role.
--   The role nightwell_shim_owner cannot log in and owns the shim schemas and functions.
--
-- Does not do:
--   It authenticates nobody, stores no file and delivers no message.
--   It grants nothing on your tables or schemas, and sets no default privileges and no
--   statement timeouts.
--
-- Tested:
--   Run as a superuser.
--   Run with: psql -v ON_ERROR_STOP=1 -f <file>
--   Tested as a superuser on PostgreSQL 17 only.
--
-- Source and licence:
--   The names and attributes of anon, authenticated and service_role follow supabase/postgres,
--   migrations/db/init-scripts/00000000000000-initial-schema.sql at commit
--   de0f94339d4e9d0622932c3a057233c687303f5e, read 2026-12-28 (PostgreSQL License,
--   Copyright (c) 2020, Supabase). The other roles and the schema are Nightwell's.

do $nightwell$
declare
  wanted pg_catalog.record;
begin
  for wanted in
    select r.name, r.attributes from (values
      ('nightwell_shim_owner', 'nologin noinherit'),
      ('anon', 'nologin noinherit'),
      ('authenticated', 'nologin noinherit'),
      ('service_role', 'nologin noinherit bypassrls'),
      ('nightwell_user_login', 'login noinherit'),
      ('nightwell_service_login', 'login noinherit')
    ) as r(name, attributes)
  loop
    if pg_catalog.to_regrole(wanted.name) is null then
      execute 'create role ' || wanted.name || ' ' || wanted.attributes;
    end if;
  end loop;
end
$nightwell$;

grant anon, authenticated to nightwell_user_login;
grant service_role to nightwell_service_login;
create schema if not exists nightwell_shim authorization nightwell_shim_owner;
grant usage on schema nightwell_shim to anon, authenticated, service_role, nightwell_user_login, nightwell_service_login;
