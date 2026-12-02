-- query: server
-- purpose: The server version number, as the setting reports it
-- min-server-version: 150000
-- page: single
-- deparse: false

select pg_catalog.current_setting('server_version_num')::pg_catalog.int4 as server_version_num;
