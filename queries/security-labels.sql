-- query: security-labels
-- purpose: The provider, object type, schema and name of each security label; never the label
-- min-server-version: 150000
-- page: single
-- deparse: false

select l.provider as provider,
  l.objtype as object_type,
  n.nspname as schema_name,
  l.objname as name
from pg_catalog.pg_seclabels l
left join pg_catalog.pg_namespace n on n.oid = l.objnamespace
order by l.provider, l.objtype, n.nspname, l.objname;
