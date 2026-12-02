-- query: column-grants
-- purpose: Each column-level privilege
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select c.oid::pg_catalog.int8 as page_key,
  c.nspname as schema_name,
  c.relname as table_name,
  ca.attname as column_name,
  pg_catalog.pg_get_userbyid(a.grantor) as grantor,
  case when a.grantee = 0 then 'public' else pg_catalog.pg_get_userbyid(a.grantee) end as grantee,
  a.privilege_type as privilege,
  a.is_grantable as grantable
from (
  select c0.oid, n0.nspname, c0.relname
  from pg_catalog.pg_class c0
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where c0.oid > $1::pg_catalog.oid
    and c0.relkind in ('r', 'p', 'v', 'm', 'f')
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
    and exists (
      select 1
      from pg_catalog.pg_attribute a0
      where a0.attrelid = c0.oid and a0.attacl[1] is not null and not a0.attisdropped
    )
  order by c0.oid
  limit $2::pg_catalog.int4
) c
join pg_catalog.pg_attribute ca on ca.attrelid = c.oid and ca.attacl is not null and not ca.attisdropped
cross join lateral pg_catalog.aclexplode(ca.attacl) as a(grantor, grantee, privilege_type, is_grantable)
order by page_key, column_name, grantor, grantee, privilege;
