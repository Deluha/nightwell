-- query: table-grants
-- purpose: Each privilege on each relation and sequence, the owner's default privileges where no explicit list is set
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select c.oid::pg_catalog.int8 as page_key,
  case when c.relkind = 'S' then 'sequence' else 'table' end as on_kind,
  c.nspname as schema_name,
  c.relname as name,
  pg_catalog.pg_get_userbyid(a.grantor) as grantor,
  case when a.grantee = 0 then 'public' else pg_catalog.pg_get_userbyid(a.grantee) end as grantee,
  a.privilege_type as privilege,
  a.is_grantable as grantable
from (
  select c0.oid, n0.nspname, c0.relname, c0.relkind, c0.relowner, c0.relacl
  from pg_catalog.pg_class c0
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where c0.oid > $1::pg_catalog.oid
    and c0.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
    and (c0.relacl is null or c0.relacl[1] is not null)
  order by c0.oid
  limit $2::pg_catalog.int4
) c
cross join lateral pg_catalog.aclexplode(
  coalesce(
    c.relacl,
    case
      when c.relkind = 'S' then pg_catalog.acldefault('s', c.relowner)
      else pg_catalog.acldefault('r', c.relowner)
    end
  )
) as a(grantor, grantee, privilege_type, is_grantable)
order by page_key, grantor, grantee, privilege;
