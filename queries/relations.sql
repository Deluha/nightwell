-- query: relations
-- purpose: Each table, view, materialized view, foreign table and sequence outside the system schemas, with ownership, row-security flags, replica identity, partition parent (schema and name) and owning extension
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select c.oid::pg_catalog.int8 as page_key,
  c.nspname as schema_name,
  c.relname as name,
  c.relkind as kind,
  pg_catalog.pg_get_userbyid(c.relowner) as owner,
  c.relrowsecurity as rls_enabled,
  c.relforcerowsecurity as rls_forced,
  c.relreplident as replica_identity,
  c.relispartition as is_partition,
  par.parent_schema_name,
  par.parent_name,
  (select x.extname
   from pg_catalog.pg_depend dx
   join pg_catalog.pg_class dxc on dxc.oid = dx.classid and dxc.relname = 'pg_class'
   join pg_catalog.pg_class rxc on rxc.oid = dx.refclassid and rxc.relname = 'pg_extension'
   join pg_catalog.pg_extension x on x.oid = dx.refobjid
   where dx.objid = c.oid and dx.objsubid = 0 and dx.deptype = 'e') as extension
from (
  select c0.oid, n0.nspname, c0.relname, c0.relkind, c0.relowner, c0.relrowsecurity,
    c0.relforcerowsecurity, c0.relreplident, c0.relispartition
  from pg_catalog.pg_class c0
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where c0.oid > $1::pg_catalog.oid
    and c0.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by c0.oid
  limit $2::pg_catalog.int4
) c
left join lateral (
  select pn.nspname as parent_schema_name, pc.relname as parent_name
  from pg_catalog.pg_inherits i
  join pg_catalog.pg_class pc on pc.oid = i.inhparent
  join pg_catalog.pg_namespace pn on pn.oid = pc.relnamespace
  where i.inhrelid = c.oid and c.relispartition
) par on true
order by page_key;
