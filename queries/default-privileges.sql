-- query: default-privileges
-- purpose: Each default privilege set by ALTER DEFAULT PRIVILEGES
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select da.oid::pg_catalog.int8 as page_key,
  pg_catalog.pg_get_userbyid(da.defaclrole) as role_name,
  n.nspname as schema_name,
  da.defaclobjtype as object_type,
  case when a.grantee = 0 then 'public' else pg_catalog.pg_get_userbyid(a.grantee) end as grantee,
  a.privilege_type as privilege,
  a.is_grantable as grantable
from (
  select da0.oid, da0.defaclrole, da0.defaclnamespace, da0.defaclobjtype, da0.defaclacl
  from pg_catalog.pg_default_acl da0
  where da0.oid > $1::pg_catalog.oid
    and da0.defaclacl[1] is not null
  order by da0.oid
  limit $2::pg_catalog.int4
) da
left join pg_catalog.pg_namespace n on n.oid = da.defaclnamespace
cross join lateral pg_catalog.aclexplode(da.defaclacl) as a(grantor, grantee, privilege_type, is_grantable)
order by page_key, grantee, privilege;
