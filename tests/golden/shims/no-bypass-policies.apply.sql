-- Nightwell shim: no-bypass-policies (policies for the service role that does not bypass row security).
--
-- Stands in for: the bypass of row security that service_role has on Supabase, for the shim roles-no-bypass.
--
-- Grants: none. Each policy permits every command to service_role on its table.
--
-- Contract:
--   Apply it after the schema is loaded. It creates one policy, nightwell_service_role, on each
--   table it was generated for: a table added later needs the script to be generated again.
--   Restrictive policies still apply to service_role.
--   Applying it drops its earlier policies first, on any table.
--
-- Does not do:
--   It authenticates nobody, stores no file and delivers no message.
--   It grants no privilege on a table and does not turn row security on.
--
-- Tested:
--   Run as a superuser.
--   Run with: psql -v ON_ERROR_STOP=1 -f <file>
--   Tested as a superuser on PostgreSQL 17 only.
--
-- Source and licence:
--   Nightwell's own; no code is adapted.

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

create policy nightwell_service_role on "app"."T a" for all to service_role using (true) with check (true);
comment on policy nightwell_service_role on "app"."T a" is 'nightwell-shim:no-bypass-policies:1';
create policy nightwell_service_role on "public"."notes" for all to service_role using (true) with check (true);
comment on policy nightwell_service_role on "public"."notes" is 'nightwell-shim:no-bypass-policies:1';

commit;
