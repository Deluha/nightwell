-- query: relation-privileges
-- purpose: What each named role may do with each relation: select, insert, update and delete, and use of its schema
-- min-server-version: 150000
-- page: keyset
-- deparse: false
-- params: role-names

select c.oid::pg_catalog.int8 as page_key,
  c.nspname as schema_name,
  c.relname as name,
  r.rolname as role_name,
  pg_catalog.has_table_privilege(r.rolname, c.oid, 'SELECT') as can_select,
  pg_catalog.has_table_privilege(r.rolname, c.oid, 'INSERT') as can_insert,
  pg_catalog.has_table_privilege(r.rolname, c.oid, 'UPDATE') as can_update,
  pg_catalog.has_table_privilege(r.rolname, c.oid, 'DELETE') as can_delete,
  pg_catalog.has_schema_privilege(r.rolname, c.relnamespace, 'USAGE') as schema_usage
from (
  select c0.oid, n0.nspname, c0.relname, c0.relnamespace
  from pg_catalog.pg_class c0
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where c0.oid > $1::pg_catalog.oid
    and c0.relkind in ('r', 'p', 'v', 'm', 'f')
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by c0.oid
  limit $2::pg_catalog.int4
) c
cross join pg_catalog.unnest($3::pg_catalog.text[]) as u(role_name)
join pg_catalog.pg_roles r on r.rolname = u.role_name
order by page_key, role_name;
