-- query: queues
-- purpose: The name and the unlogged and partitioned flags of each message queue
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: field-cap
-- requires: pgmq.meta (queue_name, is_unlogged, is_partitioned)

select case when pg_catalog.octet_length(m.queue_name) <= $1::pg_catalog.int4 then m.queue_name end as name,
  m.is_unlogged as unlogged,
  m.is_partitioned as partitioned,
  coalesce(pg_catalog.octet_length(m.queue_name) > $1::pg_catalog.int4, false) as over_cap
from only pgmq.meta m
order by m.queue_name;
