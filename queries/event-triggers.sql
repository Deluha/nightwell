-- query: event-triggers
-- purpose: Each event trigger with its event, function and enabled state
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select e.oid::pg_catalog.int8 as page_key,
  e.evtname as name,
  e.evtevent as event,
  fn.nspname as function_schema_name,
  fp.proname as function_name,
  pg_catalog.pg_get_function_identity_arguments(fp.oid) as function_arguments,
  e.evtenabled as enabled
from (
  select e0.oid, e0.evtname, e0.evtevent, e0.evtfoid, e0.evtenabled
  from pg_catalog.pg_event_trigger e0
  where e0.oid > $1::pg_catalog.oid
  order by e0.oid
  limit $2::pg_catalog.int4
) e
join pg_catalog.pg_proc fp on fp.oid = e.evtfoid
join pg_catalog.pg_namespace fn on fn.oid = fp.pronamespace
order by page_key;
