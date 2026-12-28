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

begin;

-- Refuse, changing nothing, when an object this file creates already exists and is not this shim's own.
-- to_regclass raises on a function's name with a qualified argument type, so it sees table names only.
do $nightwell$
declare
  problems pg_catalog.text;
begin
  with wanted(kind, name) as (
    values
      ('schema', 'extensions')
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
  where coalesce(f.marker, '') !~ '^nightwell-shim:extensions-schema:[0-9]+$';
  if problems is not null then
    raise exception 'refused, nothing was changed: not created by shim extensions-schema: %', problems;
  end if;
end
$nightwell$;

create schema if not exists extensions authorization nightwell_shim_owner;
grant usage on schema extensions to anon, authenticated, service_role;

comment on schema extensions is 'nightwell-shim:extensions-schema:1';

commit;
