-- query: storage-migration
-- purpose: The name of the newest migration the storage service has recorded
-- min-server-version: 150000
-- page: single
-- deparse: false
-- requires: storage.migrations (id, name)

select m.name as name
from storage.migrations m
order by m.id desc
limit 1;
