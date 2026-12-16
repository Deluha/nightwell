-- query: buckets
-- purpose: Each storage bucket with its public flag
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: field-cap
-- requires: storage.buckets (id, name, public)

select case when pg_catalog.octet_length(b.id) <= $1::pg_catalog.int4 then b.id end as id,
  case when pg_catalog.octet_length(b.name) <= $1::pg_catalog.int4 then b.name end as name,
  b.public as public,
  coalesce(
    pg_catalog.octet_length(b.id) > $1::pg_catalog.int4 or pg_catalog.octet_length(b.name) > $1::pg_catalog.int4,
    false
  ) as over_cap
from only storage.buckets b
order by b.id;
