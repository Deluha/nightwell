-- Removes Nightwell shim no-bypass-policies, version 1 (Policies for the service role).
-- Refuses, changing nothing, when a policy of the name it creates is not this shim's own.
-- Drops every policy of its own, on any table.
-- It authenticates nobody, stores no file and delivers no message.
-- Run as a superuser.
-- Run with: psql -v ON_ERROR_STOP=1 -f <file>
-- Tested as a superuser on PostgreSQL 17 only.

begin;

do $nightwell$
declare
  problems pg_catalog.text;
  own pg_catalog.record;
begin
  select pg_catalog.string_agg(pg_catalog.pg_describe_object('pg_catalog.pg_policy'::pg_catalog.regclass, p.oid, 0), ', ' order by p.oid)
  into problems
  from pg_catalog.pg_policy p
  where p.polname = 'nightwell_service_role'
    and coalesce(pg_catalog.obj_description(p.oid, 'pg_policy'), '') !~ '^nightwell-shim:no-bypass-policies:[0-9]+$';
  if problems is not null then
    raise exception 'refused, nothing was changed: not created by shim no-bypass-policies: %', problems;
  end if;
  for own in select p.polrelid::pg_catalog.regclass as target from pg_catalog.pg_policy p where p.polname = 'nightwell_service_role'
  loop
    execute 'drop policy nightwell_service_role on ' || own.target;
  end loop;
end
$nightwell$;

commit;
