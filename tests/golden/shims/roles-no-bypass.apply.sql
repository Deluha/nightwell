-- Nightwell shim: roles-no-bypass (stand-in roles, none bypassing row security).
--
-- Stands in for: the roles anon, authenticated and service_role of the Supabase Postgres image, for a
-- service that does not allow a role that bypasses row security. An alternative to the shim roles.
--
-- Grants: anon and authenticated to nightwell_user_login; service_role to nightwell_service_login; usage on schema nightwell_shim to anon, authenticated, service_role, nightwell_user_login and nightwell_service_login.
--
-- Contract:
--   anon, authenticated and service_role cannot log in; no role bypasses row security.
--   service_role reads and writes rows of a protected table only through policies: apply the shim
--   no-bypass-policies after the schema is loaded. Restrictive policies still apply to service_role.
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
--   Copyright (c) 2020, Supabase), without the bypass attribute of service_role. The other roles and
--   the schema are Nightwell's.

begin;

-- Refuse, changing nothing, when an object this file creates already exists and is not this shim's own.
-- to_regclass raises on a function's name with a qualified argument type, so it sees table names only.
do $nightwell$
declare
  problems pg_catalog.text;
begin
  with wanted(kind, name) as (
    values
      ('role', 'nightwell_shim_owner'),
      ('role', 'anon'),
      ('role', 'authenticated'),
      ('role', 'service_role'),
      ('role', 'nightwell_user_login'),
      ('role', 'nightwell_service_login'),
      ('schema', 'nightwell_shim')
  ), found as (
    select w.kind, w.name, pg_catalog.shobj_description(pg_catalog.to_regrole(w.name), 'pg_authid') as marker
    from wanted w where w.kind = 'role' and pg_catalog.to_regrole(w.name) is not null
    union all
    select w.kind, w.name, pg_catalog.obj_description(pg_catalog.to_regnamespace(w.name), 'pg_namespace')
    from wanted w where w.kind = 'schema' and pg_catalog.to_regnamespace(w.name) is not null
    union all
    select w.kind, w.name, pg_catalog.obj_description(pg_catalog.to_regprocedure(w.name), 'pg_proc')
    from wanted w where w.kind = 'function' and pg_catalog.to_regprocedure(w.name) is not null
    union all
    select w.kind, w.name, pg_catalog.obj_description(pg_catalog.to_regclass(case when w.kind = 'table' then w.name end), 'pg_class')
    from wanted w where w.kind = 'table' and pg_catalog.to_regclass(case when w.kind = 'table' then w.name end) is not null
  )
  select pg_catalog.string_agg(f.kind || ' ' || f.name, ', ' order by f.kind, f.name) into problems
  from found f
  where coalesce(f.marker, '') !~ '^nightwell-shim:roles-no-bypass:[0-9]+$';
  if problems is not null then
    raise exception 'refused, nothing was changed: not created by shim roles-no-bypass: %', problems;
  end if;
end
$nightwell$;

do $nightwell$
declare
  wanted pg_catalog.record;
begin
  for wanted in
    select r.name, r.attributes from (values
      ('nightwell_shim_owner', 'nologin noinherit'),
      ('anon', 'nologin noinherit'),
      ('authenticated', 'nologin noinherit'),
      ('service_role', 'nologin noinherit'),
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

comment on role nightwell_shim_owner is 'nightwell-shim:roles-no-bypass:1';
comment on role anon is 'nightwell-shim:roles-no-bypass:1';
comment on role authenticated is 'nightwell-shim:roles-no-bypass:1';
comment on role service_role is 'nightwell-shim:roles-no-bypass:1';
comment on role nightwell_user_login is 'nightwell-shim:roles-no-bypass:1';
comment on role nightwell_service_login is 'nightwell-shim:roles-no-bypass:1';
comment on schema nightwell_shim is 'nightwell-shim:roles-no-bypass:1';

commit;
