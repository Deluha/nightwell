-- query: schema-grants
-- purpose: Each privilege on each schema, the owner's default privileges where no explicit list is set
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select n.oid::pg_catalog.int8 as page_key,
  n.nspname as schema_name,
  pg_catalog.pg_get_userbyid(a.grantor) as grantor,
  case when a.grantee = 0 then 'public' else pg_catalog.pg_get_userbyid(a.grantee) end as grantee,
  a.privilege_type as privilege,
  a.is_grantable as grantable
from (
  select n0.oid, n0.nspname, n0.nspowner, n0.nspacl
  from pg_catalog.pg_namespace n0
  where n0.oid > $1::pg_catalog.oid
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
    and (n0.nspacl is null or n0.nspacl[1] is not null)
  order by n0.oid
  limit $2::pg_catalog.int4
) n
cross join lateral pg_catalog.aclexplode(
  coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
) as a(grantor, grantee, privilege_type, is_grantable)
order by page_key, grantor, grantee, privilege;
