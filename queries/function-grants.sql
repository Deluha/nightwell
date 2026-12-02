-- query: function-grants
-- purpose: Each privilege on each routine, the owner's default privileges where no explicit list is set
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select p.oid::pg_catalog.int8 as page_key,
  p.nspname as schema_name,
  p.proname as name,
  pg_catalog.pg_get_function_identity_arguments(p.oid) as arguments,
  pg_catalog.pg_get_userbyid(a.grantor) as grantor,
  case when a.grantee = 0 then 'public' else pg_catalog.pg_get_userbyid(a.grantee) end as grantee,
  a.privilege_type as privilege,
  a.is_grantable as grantable
from (
  select p0.oid, n0.nspname, p0.proname, p0.proowner, p0.proacl
  from pg_catalog.pg_proc p0
  join pg_catalog.pg_namespace n0 on n0.oid = p0.pronamespace
  where p0.oid > $1::pg_catalog.oid
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
    and (p0.proacl is null or p0.proacl[1] is not null)
  order by p0.oid
  limit $2::pg_catalog.int4
) p
cross join lateral pg_catalog.aclexplode(
  coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
) as a(grantor, grantee, privilege_type, is_grantable)
order by page_key, grantor, grantee, privilege;
