-- query: triggers
-- purpose: Each user trigger with its table, function, definition and enabled state
-- min-server-version: 150000
-- page: keyset
-- deparse: true
-- params: field-cap

select t.oid::pg_catalog.int8 as page_key,
  t.nspname as schema_name,
  t.relname as table_name,
  t.tgname as name,
  fn.nspname as function_schema_name,
  fp.proname as function_name,
  pg_catalog.pg_get_function_identity_arguments(fp.oid) as function_arguments,
  case when pg_catalog.octet_length(d.definition) <= $3::pg_catalog.int4 then d.definition end as definition,
  t.tgenabled as enabled,
  coalesce(pg_catalog.octet_length(d.definition) > $3::pg_catalog.int4, false) as over_cap
from (
  select t0.oid, n0.nspname, c0.relname, t0.tgname, t0.tgfoid, t0.tgenabled
  from pg_catalog.pg_trigger t0
  join pg_catalog.pg_class c0 on c0.oid = t0.tgrelid
  join pg_catalog.pg_namespace n0 on n0.oid = c0.relnamespace
  where t0.oid > $1::pg_catalog.oid
    and not t0.tgisinternal
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by t0.oid
  limit $2::pg_catalog.int4
) t
join pg_catalog.pg_proc fp on fp.oid = t.tgfoid
join pg_catalog.pg_namespace fn on fn.oid = fp.pronamespace
cross join lateral (select pg_catalog.pg_get_triggerdef(t.oid) as definition offset 0) d
order by page_key;
