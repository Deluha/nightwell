-- query: user-mappings
-- purpose: The server and role of each user mapping; never its options
-- min-server-version: 150000
-- page: single
-- deparse: false

select um.srvname as server,
  um.usename as role
from pg_catalog.pg_user_mappings um
order by um.srvname, um.usename;
