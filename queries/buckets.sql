-- query: buckets
-- purpose: Each storage bucket with its public flag
-- min-server-version: 150000
-- page: single
-- deparse: false
-- requires: storage.buckets (id, name, public)

select b.id as id,
  b.name as name,
  b.public as public
from storage.buckets b
order by b.id;
