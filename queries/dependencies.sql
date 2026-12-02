-- query: dependencies
-- purpose: Each recorded dependency of a policy, default, constraint, rule, routine or trigger on a routine, relation or type, with both identities
-- min-server-version: 150000
-- page: keyset
-- deparse: true

select distinct k.objid::pg_catalog.int8 as page_key,
  fo.object_type as from_type,
  fo.object_schema as from_schema,
  fo.object_name as from_name,
  fo.object_identity as from_identity,
  ro.object_type as to_type,
  ro.object_schema as to_schema,
  ro.object_name as to_name,
  ro.object_identity as to_identity
from (
  select d0.objid
  from pg_catalog.pg_depend d0
  join pg_catalog.pg_class dc0 on dc0.oid = d0.classid
  join pg_catalog.pg_class rc0 on rc0.oid = d0.refclassid
  where d0.objid > $1::pg_catalog.oid
    and dc0.relname in ('pg_policy', 'pg_attrdef', 'pg_constraint', 'pg_rewrite', 'pg_proc', 'pg_trigger')
    and rc0.relname in ('pg_proc', 'pg_class', 'pg_type')
    and d0.deptype in ('n', 'a')
    and d0.objid > 16383
    and d0.refobjid > 16383
  group by d0.objid
  order by d0.objid
  limit $2::pg_catalog.int4
) k
join pg_catalog.pg_depend d on d.objid = k.objid
join pg_catalog.pg_class dc on dc.oid = d.classid
join pg_catalog.pg_class rc on rc.oid = d.refclassid
cross join lateral pg_catalog.pg_identify_object(d.classid, d.objid, d.objsubid)
  as fo(object_type, object_schema, object_name, object_identity)
cross join lateral pg_catalog.pg_identify_object(d.refclassid, d.refobjid, d.refobjsubid)
  as ro(object_type, object_schema, object_name, object_identity)
where dc.relname in ('pg_policy', 'pg_attrdef', 'pg_constraint', 'pg_rewrite', 'pg_proc', 'pg_trigger')
    and rc.relname in ('pg_proc', 'pg_class', 'pg_type')
    and d.deptype in ('n', 'a')
    and d.objid > 16383
    and d.refobjid > 16383
  and coalesce(fo.object_schema, '') not in ('pg_catalog', 'information_schema')
  and coalesce(ro.object_schema, '') not in ('pg_catalog', 'information_schema')
order by page_key, from_type, from_identity, to_type, to_identity;
