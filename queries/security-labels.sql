-- query: security-labels
-- purpose: The provider, object type, schema and name of each security label; never the label
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: field-cap

select case when pg_catalog.octet_length(l.provider) <= $1::pg_catalog.int4 then l.provider end as provider,
  l.objtype as object_type,
  n.nspname as schema_name,
  case when pg_catalog.octet_length(l.objname) <= $1::pg_catalog.int4 then l.objname end as name,
  coalesce(
    pg_catalog.octet_length(l.provider) > $1::pg_catalog.int4 or pg_catalog.octet_length(l.objname) > $1::pg_catalog.int4,
    false
  ) as over_cap
from pg_catalog.pg_seclabels l
left join pg_catalog.pg_namespace n on n.oid = l.objnamespace
order by l.provider, l.objtype, n.nspname, l.objname;
