-- query: queues
-- purpose: The name and the unlogged and partitioned flags of each message queue
-- min-server-version: 150000
-- page: single
-- deparse: false
-- requires: pgmq.meta (queue_name, is_unlogged, is_partitioned)

select m.queue_name as name,
  m.is_unlogged as unlogged,
  m.is_partitioned as partitioned
from pgmq.meta m
order by m.queue_name;
