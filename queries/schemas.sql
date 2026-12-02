-- query: schemas
-- purpose: Each schema outside the system schemas, with its owner and the extension that owns it
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select n.oid::pg_catalog.int8 as page_key,
  n.nspname as name,
  pg_catalog.pg_get_userbyid(n.nspowner) as owner,
  (select x.extname
      from pg_catalog.pg_depend dx
      join pg_catalog.pg_class dxc on dxc.oid = dx.classid and dxc.relname = 'pg_namespace'
      join pg_catalog.pg_class rxc on rxc.oid = dx.refclassid and rxc.relname = 'pg_extension'
      join pg_catalog.pg_extension x on x.oid = dx.refobjid
      where dx.objid = n.oid and dx.objsubid = 0 and dx.deptype = 'e') as extension
from (
  select n0.oid, n0.nspname, n0.nspowner
  from pg_catalog.pg_namespace n0
  where n0.oid > $1::pg_catalog.oid
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
      and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by n0.oid
  limit $2::pg_catalog.int4
) n
order by page_key;
