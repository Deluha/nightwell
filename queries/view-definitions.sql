-- query: view-definitions
-- purpose: The definition of each view and materialized view
-- min-server-version: 150000
-- page: keyset
-- deparse: true
-- params: field-cap

select c.oid::pg_catalog.int8 as page_key,
  c.nspname as schema_name,
  c.relname as name,
  case when pg_catalog.octet_length(d.definition) <= $3::pg_catalog.int4 then d.definition end as definition,
  coalesce(pg_catalog.octet_length(d.definition) > $3::pg_catalog.int4, false) as over_cap
from (
  select c0.oid, n0.nspname, c0.relname
  from pg_catalog.pg_class c0
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where c0.oid > $1::pg_catalog.oid
    and c0.relkind in ('v', 'm')
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by c0.oid
  limit $2::pg_catalog.int4
) c
cross join lateral (select pg_catalog.pg_get_viewdef(c.oid) as definition offset 0) d
order by page_key;
