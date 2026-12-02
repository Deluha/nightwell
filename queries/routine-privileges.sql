-- query: routine-privileges
-- purpose: What each named role may do with each routine: execute it, and use its schema
-- min-server-version: 150000
-- page: keyset
-- deparse: false
-- params: role-names

select p.oid::pg_catalog.int8 as page_key,
  p.nspname as schema_name,
  p.proname as name,
  pg_catalog.pg_get_function_identity_arguments(p.oid) as arguments,
  r.rolname as role_name,
  pg_catalog.has_function_privilege(r.rolname, p.oid, 'EXECUTE') as can_execute,
  pg_catalog.has_schema_privilege(r.rolname, p.pronamespace, 'USAGE') as schema_usage
from (
  select p0.oid, n0.nspname, p0.proname, p0.pronamespace
  from pg_catalog.pg_proc p0
  join pg_catalog.pg_namespace n0 on n0.oid = p0.pronamespace
  where p0.oid > $1::pg_catalog.oid
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by p0.oid
  limit $2::pg_catalog.int4
) p
cross join pg_catalog.unnest($3::pg_catalog.text[]) as u(role_name)
join pg_catalog.pg_roles r on r.rolname = u.role_name
order by page_key, role_name;
