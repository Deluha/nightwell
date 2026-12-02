-- query: extensions
-- purpose: Each installed extension with its version and schema
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select e.oid::pg_catalog.int8 as page_key,
  e.extname as name,
  e.extversion as version,
  n.nspname as schema_name
from (
  select e0.oid, e0.extname, e0.extversion, e0.extnamespace
  from pg_catalog.pg_extension e0
  where e0.oid > $1::pg_catalog.oid
  order by e0.oid
  limit $2::pg_catalog.int4
) e
join pg_catalog.pg_namespace n on n.oid = e.extnamespace
order by page_key;
