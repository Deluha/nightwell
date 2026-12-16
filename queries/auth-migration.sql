-- query: auth-migration
-- purpose: The newest migration version the auth service has recorded
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: field-cap
-- requires: auth.schema_migrations (version)

select case when pg_catalog.octet_length(m.version) <= $1::pg_catalog.int4 then m.version end as version,
  coalesce(pg_catalog.octet_length(m.version) > $1::pg_catalog.int4, false) as over_cap
from only auth.schema_migrations m
order by m.version desc
limit 1;
