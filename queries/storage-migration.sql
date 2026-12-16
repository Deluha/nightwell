-- query: storage-migration
-- purpose: The name of the newest migration the storage service has recorded
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: field-cap
-- requires: storage.migrations (id, name)

select case when pg_catalog.octet_length(m.name) <= $1::pg_catalog.int4 then m.name end as name,
  coalesce(pg_catalog.octet_length(m.name) > $1::pg_catalog.int4, false) as over_cap
from only storage.migrations m
order by m.id desc
limit 1;
