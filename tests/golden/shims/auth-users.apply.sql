-- Nightwell shim: auth-users (stand-in user table).
--
-- Stands in for: the table auth.users of Supabase Auth, so that foreign keys to it and reads of the
-- recorded columns stay valid.
--
-- Grants: none; every privilege on auth.users is revoked from PUBLIC.
--
-- Contract:
--   It holds no users: the user ids must be loaded before the foreign keys are validated.
--   Besides id, its columns are the recorded ones, nullable and without default. A column whose
--   type is not in the built-in list is left out.
--   For each set of columns other than id that a foreign key references, it adds a unique
--   constraint, unless a column was left out, a type cannot be unique or the set has over 32
--   columns. A foreign key whose set gets none is named in the output and is not covered.
--   Row security is on and no policy is created. The stand-in roles get no privilege on it.
--
-- Does not do:
--   It authenticates nobody, stores no file and delivers no message.
--   Beyond these and the primary key on id it adds no constraint, index or trigger. It copies no row.
--   It does not run twice: run its removal script first. Removal refuses while it holds a row.
--
-- Tested:
--   Run as a superuser.
--   Run with: psql -v ON_ERROR_STOP=1 -f <file>
--   Tested as a superuser on PostgreSQL 17 only.
--
-- Source and licence:
--   Nightwell's own definition; no code is adapted.

begin;

-- Refuse, changing nothing, when an object this file creates already exists and is not this shim's own.
-- to_regclass raises on a function's name with a qualified argument type, so it sees table names only.
do $nightwell$
declare
  problems pg_catalog.text;
begin
  with wanted(kind, name) as (
    values
      ('table', 'auth.users')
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
  where coalesce(f.marker, '') !~ '^nightwell-shim:auth-users:[0-9]+$';
  if problems is not null then
    raise exception 'refused, nothing was changed: not created by shim auth-users: %', problems;
  end if;
end
$nightwell$;

do $nightwell$
begin
  if pg_catalog.to_regclass('auth.users') is not null then
    raise exception 'refused, nothing was changed: auth.users exists; run its removal script first';
  end if;
end
$nightwell$;

create table auth.users (
  id pg_catalog.uuid primary key,
  "created_at" pg_catalog.timestamptz,
  "email" pg_catalog.varchar,
  "tags" pg_catalog.text[],
  constraint users_key_1 unique ("tags", "created_at"),
  constraint users_key_2 unique ("email")
);
alter table auth.users owner to nightwell_shim_owner;
alter table auth.users enable row level security;
revoke all on table auth.users from public;

comment on table auth.users is 'nightwell-shim:auth-users:1';

commit;
