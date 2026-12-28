-- query: comments
-- purpose: The identity of each commented object, the length of its comment and, only when the whole comment is a Nightwell shim marker, that marker; never other comment text
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select k.objoid::pg_catalog.int8 as page_key,
  o.object_type as object_type,
  o.object_schema as object_schema,
  o.object_name as object_name,
  o.object_identity as object_identity,
  pg_catalog.length(d.description) as comment_length,
  case when d.description ~ '^nightwell-shim:[a-z0-9-]{1,64}:[0-9]{1,6}$' then d.description end as shim
from (
  select d0.objoid
  from pg_catalog.pg_description d0
  where d0.objoid > $1::pg_catalog.oid
    and d0.objoid > 16383
  group by d0.objoid
  order by d0.objoid
  limit $2::pg_catalog.int4
) k
join pg_catalog.pg_description d on d.objoid = k.objoid
cross join lateral pg_catalog.pg_identify_object(d.classoid, d.objoid, d.objsubid)
  as o(object_type, object_schema, object_name, object_identity)
where coalesce(o.object_schema, '') not in ('pg_catalog', 'information_schema')
order by page_key, object_type, object_identity;
