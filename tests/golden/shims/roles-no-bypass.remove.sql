-- Removes Nightwell shim roles-no-bypass, version 1 (Stand-in roles, none bypassing row security).
-- Refuses, changing nothing, when an object is not this shim's own, something depends on one or
-- a stand-in table holds rows.
-- A membership in one of its roles, or one that such a role holds in a role outside the shim,
-- counts as a dependent, the running role's own included; memberships between the shim's own
-- roles do not.
-- PostgreSQL does not track calls inside function bodies held as text, so those are not listed.
-- It authenticates nobody, stores no file and delivers no message.
-- Run as a superuser.
-- Run with: psql -v ON_ERROR_STOP=1 -f <file>
-- Tested as a superuser on PostgreSQL 17 only.

begin;

-- Refuse, changing nothing, when an object is not this shim's own, something still depends on one, or a
-- stand-in table holds rows.
set local row_security = off;

-- to_regclass raises on a function's name with a qualified argument type, so it sees table names only.
do $nightwell$
declare
  problems pg_catalog.text;
  stand_in pg_catalog.text;
  filled pg_catalog.bool;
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
    select w.kind, w.name, 'pg_catalog.pg_authid'::pg_catalog.regclass::pg_catalog.oid as classid,
      pg_catalog.to_regrole(w.name)::pg_catalog.oid as objid,
      pg_catalog.shobj_description(pg_catalog.to_regrole(w.name), 'pg_authid') as marker
    from wanted w where w.kind = 'role' and pg_catalog.to_regrole(w.name) is not null
    union all
    select w.kind, w.name, 'pg_catalog.pg_namespace'::pg_catalog.regclass,
      pg_catalog.to_regnamespace(w.name),
      pg_catalog.obj_description(pg_catalog.to_regnamespace(w.name), 'pg_namespace')
    from wanted w where w.kind = 'schema' and pg_catalog.to_regnamespace(w.name) is not null
    union all
    select w.kind, w.name, 'pg_catalog.pg_proc'::pg_catalog.regclass,
      pg_catalog.to_regprocedure(w.name),
      pg_catalog.obj_description(pg_catalog.to_regprocedure(w.name), 'pg_proc')
    from wanted w where w.kind = 'function' and pg_catalog.to_regprocedure(w.name) is not null
    union all
    select w.kind, w.name, 'pg_catalog.pg_class'::pg_catalog.regclass,
      pg_catalog.to_regclass(case when w.kind = 'table' then w.name end),
      pg_catalog.obj_description(pg_catalog.to_regclass(case when w.kind = 'table' then w.name end), 'pg_class')
    from wanted w where w.kind = 'table' and pg_catalog.to_regclass(case when w.kind = 'table' then w.name end) is not null
  ), dependents as (
    select pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) as what, f.kind, f.name
    from found f
    join pg_catalog.pg_depend d on d.refclassid = f.classid and d.refobjid = f.objid
    where d.deptype in ('n', 'a')
      and not exists (select from found own where own.classid = d.classid and own.objid = d.objid)
      -- The table's primary key, the unique constraints this shim names users_key_<n>, its not-null
      -- constraints and its defaults are dropped with it. Any other unique constraint is a dependent.
      and not (d.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass and d.deptype = 'a')
      and not exists (
        select from pg_catalog.pg_constraint c
        where d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass and c.oid = d.objid
          and c.conrelid = f.objid
          and (c.contype in ('p', 'n') or (c.contype = 'u' and c.conname ~ '^users_key_[0-9]+$'))
      )
    union
    select case
        when s.dbid in (0, (select b.oid from pg_catalog.pg_database b where b.datname = pg_catalog.current_database()))
          then pg_catalog.pg_describe_object(s.classid, s.objid, s.objsubid)
        else 'an object in database ' || (select b.datname from pg_catalog.pg_database b where b.oid = s.dbid)
      end, f.kind, f.name
    from found f
    join pg_catalog.pg_shdepend s on s.refclassid = f.classid and s.refobjid = f.objid
    where s.classid <> 'pg_catalog.pg_auth_members'::pg_catalog.regclass
      and not exists (select from found own where own.classid = s.classid and own.objid = s.objid)
    union
    select 'membership of role ' || m.member::pg_catalog.regrole::pg_catalog.text, f.kind, f.name
    from found f
    join pg_catalog.pg_auth_members m on f.kind = 'role' and m.roleid = f.objid
    where not exists (select from found own where own.kind = 'role' and own.objid = m.member)
    union
    -- Dropping a role also ends the memberships it holds in other roles.
    select 'membership in role ' || m.roleid::pg_catalog.regrole::pg_catalog.text, f.kind, f.name
    from found f
    join pg_catalog.pg_auth_members m on f.kind = 'role' and m.member = f.objid
    where not exists (select from found own where own.kind = 'role' and own.objid = m.roleid)
  ), listed(line) as (
    select f.kind || ' ' || f.name || ' was not created by shim roles-no-bypass'
    from found f where coalesce(f.marker, '') !~ '^nightwell-shim:roles-no-bypass:[0-9]+$'
    union
    select d.what || ' depends on ' || d.kind || ' ' || d.name from dependents d
  )
  select pg_catalog.string_agg(l.line, '; ' order by l.line) into problems from listed l;
  if problems is not null then
    raise exception 'refused, nothing was changed: %', problems;
  end if;
  for stand_in in
    select t.name from (values
      ('role', 'nightwell_shim_owner'),
      ('role', 'anon'),
      ('role', 'authenticated'),
      ('role', 'service_role'),
      ('role', 'nightwell_user_login'),
      ('role', 'nightwell_service_login'),
      ('schema', 'nightwell_shim')
    ) as t(kind, name)
    where t.kind = 'table' and pg_catalog.to_regclass(case when t.kind = 'table' then t.name end) is not null
  loop
    execute 'lock table ' || stand_in || ' in access exclusive mode';
    execute 'select exists (select from ' || stand_in || ')' into filled;
    if filled then
      raise exception 'refused, nothing was changed: table % holds rows', stand_in;
    end if;
  end loop;
end
$nightwell$;

drop schema if exists nightwell_shim restrict;
drop role if exists nightwell_service_login;
drop role if exists nightwell_user_login;
drop role if exists service_role;
drop role if exists authenticated;
drop role if exists anon;
drop role if exists nightwell_shim_owner;

commit;
