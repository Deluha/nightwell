-- query: routines
-- purpose: Each function, procedure, aggregate and window function with its security mode, settings, result and body
-- min-server-version: 150000
-- page: keyset
-- deparse: true
-- params: field-cap

select p.oid::pg_catalog.int8 as page_key,
  p.nspname as schema_name,
  p.proname as name,
  pg_catalog.pg_get_function_identity_arguments(p.oid) as arguments,
  p.prokind as kind,
  l.lanname as language,
  p.prosecdef as security_definer,
  pg_catalog.pg_get_userbyid(p.proowner) as owner,
  case when pg_catalog.octet_length(p.proconfig::pg_catalog.text) <= $3::pg_catalog.int4 then p.proconfig end as settings,
  pg_catalog.pg_get_function_result(p.oid) as result,
  case when l.lanname <> 'c' and l.lanname <> 'internal' and pg_catalog.octet_length(p.prosrc) <= $3::pg_catalog.int4 then p.prosrc end as body,
  case when pg_catalog.octet_length(sb.sql_body) <= $3::pg_catalog.int4 then sb.sql_body end as sql_body,
  coalesce(
    pg_catalog.octet_length(p.proconfig::pg_catalog.text) > $3::pg_catalog.int4
    or (l.lanname <> 'c' and l.lanname <> 'internal' and pg_catalog.octet_length(p.prosrc) > $3::pg_catalog.int4)
    or pg_catalog.octet_length(sb.sql_body) > $3::pg_catalog.int4,
    false
  ) as over_cap,
  (select x.extname
   from pg_catalog.pg_depend dx
   join pg_catalog.pg_class dxc on dxc.oid = dx.classid and dxc.relname = 'pg_proc'
   join pg_catalog.pg_class rxc on rxc.oid = dx.refclassid and rxc.relname = 'pg_extension'
   join pg_catalog.pg_extension x on x.oid = dx.refobjid
   where dx.objid = p.oid and dx.objsubid = 0 and dx.deptype = 'e') as extension
from (
  select p0.oid, n0.nspname, p0.proname, p0.prokind, p0.prolang, p0.prosecdef, p0.proowner,
    p0.proconfig, p0.prosrc, p0.prosqlbody
  from pg_catalog.pg_proc p0
  join pg_catalog.pg_namespace n0 on n0.oid = p0.pronamespace
  where p0.oid > $1::pg_catalog.oid
    and n0.nspname <> 'pg_catalog' and n0.nspname <> 'information_schema' and n0.nspname <> 'pg_toast'
    and n0.nspname !~ '^pg_temp_' and n0.nspname !~ '^pg_toast_temp_'
  order by p0.oid
  limit $2::pg_catalog.int4
) p
join pg_catalog.pg_language l on l.oid = p.prolang
cross join lateral (
  select case when p.prosqlbody is not null then pg_catalog.pg_get_function_sqlbody(p.oid) end as sql_body
  offset 0
) sb
order by page_key;
