-- query: constraints
-- purpose: Each constraint on a relation, with its definition and the relation a foreign key references
-- min-server-version: 150000
-- page: keyset
-- deparse: true
-- params: field-cap

select k.oid::pg_catalog.int8 as page_key,
  k.nspname as schema_name,
  k.relname as table_name,
  k.conname as name,
  k.contype as kind,
  case when pg_catalog.octet_length(d.definition) <= $3::pg_catalog.int4 then d.definition end as definition,
  rn.nspname as ref_schema_name,
  rc.relname as ref_table_name,
  coalesce(pg_catalog.octet_length(d.definition) > $3::pg_catalog.int4, false) as over_cap
from (
  select k0.oid, n0.nspname, c0.relname, k0.conname, k0.contype, k0.confrelid
  from pg_catalog.pg_constraint k0
  join pg_catalog.pg_class c0 on c0.oid = k0.conrelid
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where k0.oid > $1::pg_catalog.oid
    and k0.conrelid <> 0
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by k0.oid
  limit $2::pg_catalog.int4
) k
left join pg_catalog.pg_class rc on rc.oid = k.confrelid
left join pg_catalog.pg_namespace rn on rn.oid = rc.relnamespace
cross join lateral (select pg_catalog.pg_get_constraintdef(k.oid) as definition offset 0) d
order by page_key;
