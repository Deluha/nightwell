-- query: auth-migration
-- purpose: The newest migration version the auth service has recorded
-- min-server-version: 150000
-- page: single
-- deparse: false
-- requires: auth.schema_migrations (version)

select m.version as version
from auth.schema_migrations m
order by m.version desc
limit 1;
