-- query: foreign-servers
-- purpose: Each foreign server with its foreign data wrapper and the extension that owns the wrapper's handler function; no options
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select s.oid::pg_catalog.int8 as page_key,
  s.srvname as name,
  w.fdwname as wrapper,
  (select x.extname
      from pg_catalog.pg_depend dx
      join pg_catalog.pg_class dxc on dxc.oid = dx.classid and dxc.relname = 'pg_proc'
      join pg_catalog.pg_class rxc on rxc.oid = dx.refclassid and rxc.relname = 'pg_extension'
      join pg_catalog.pg_extension x on x.oid = dx.refobjid
      where dx.objid = w.fdwhandler and dx.objsubid = 0 and dx.deptype = 'e') as handler_extension
from (
  select s0.oid, s0.srvname, s0.srvfdw
  from pg_catalog.pg_foreign_server s0
  where s0.oid > $1::pg_catalog.oid
  order by s0.oid
  limit $2::pg_catalog.int4
) s
join pg_catalog.pg_foreign_data_wrapper w on w.oid = s.srvfdw
order by page_key;
