-- query: columns
-- purpose: Each column of each relation with its type, generated flag and default or generation expression
-- min-server-version: 150000
-- page: keyset
-- deparse: true
-- params: field-cap

select c.oid::pg_catalog.int8 as page_key,
  c.nspname as schema_name,
  c.relname as table_name,
  a.attname as column_name,
  a.attnum as attnum,
  pg_catalog.format_type(a.atttypid, a.atttypmod) as type,
  a.attgenerated as generated,
  case when pg_catalog.octet_length(x.expression) <= $3::pg_catalog.int4 then x.expression end as expression,
  coalesce(pg_catalog.octet_length(x.expression) > $3::pg_catalog.int4, false) as over_cap
from (
  select c0.oid, n0.nspname, c0.relname
  from pg_catalog.pg_class c0
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where c0.oid > $1::pg_catalog.oid
    and c0.relkind in ('r', 'p', 'v', 'm', 'f')
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
    and exists (
      select 1
      from pg_catalog.pg_attribute a0
      where a0.attrelid = c0.oid and a0.attnum > 0 and not a0.attisdropped
    )
  order by c0.oid
  limit $2::pg_catalog.int4
) c
join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
left join pg_catalog.pg_attrdef ad on ad.adrelid = a.attrelid and ad.adnum = a.attnum
cross join lateral (select pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) as expression offset 0) x
order by page_key, attnum;
