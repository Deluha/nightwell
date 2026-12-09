-- query: buckets
-- purpose: Each storage bucket with its public flag, size limit and allowed media types
-- min-server-version: 150000
-- page: single
-- deparse: false
-- requires: storage.buckets (id, name, public, file_size_limit, allowed_mime_types)

select b.id as id,
  b.name as name,
  b.public as public,
  b.file_size_limit as file_size_limit,
  b.allowed_mime_types as allowed_mime_types
from storage.buckets b
order by b.id;
