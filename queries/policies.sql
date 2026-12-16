-- query: policies
-- purpose: Each row-security policy with its command, roles and deparsed expressions
-- min-server-version: 150000
-- page: keyset
-- deparse: true
-- params: field-cap

select p.oid::pg_catalog.int8 as page_key,
  p.nspname as schema_name,
  p.relname as table_name,
  p.polname as name,
  p.polcmd as command,
  p.polpermissive as permissive,
  (select pg_catalog.array_agg(coalesce(ro.rolname, 'public')::pg_catalog.text order by coalesce(ro.rolname, 'public')::pg_catalog.text)
   from pg_catalog.unnest(p.polroles) as u(role_oid)
   left join pg_catalog.pg_roles ro on ro.oid = u.role_oid) as roles,
  case when pg_catalog.octet_length(e.using_expression) <= $3::pg_catalog.int4 then e.using_expression end as using_expression,
  case when pg_catalog.octet_length(e.check_expression) <= $3::pg_catalog.int4 then e.check_expression end as check_expression,
  coalesce(
    pg_catalog.octet_length(e.using_expression) > $3::pg_catalog.int4
    or pg_catalog.octet_length(e.check_expression) > $3::pg_catalog.int4,
    false
  ) as over_cap
from (
  select p0.oid, n0.nspname, c0.relname, p0.polname, p0.polcmd, p0.polpermissive, p0.polroles,
    p0.polqual, p0.polwithcheck, p0.polrelid
  from pg_catalog.pg_policy p0
  join pg_catalog.pg_class c0 on c0.oid = p0.polrelid
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where p0.oid > $1::pg_catalog.oid
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by p0.oid
  limit $2::pg_catalog.int4
) p
cross join lateral (
  select pg_catalog.pg_get_expr(p.polqual, p.polrelid) as using_expression,
    pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) as check_expression
  offset 0
) e
order by page_key;
