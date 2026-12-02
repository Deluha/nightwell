-- query: publications
-- purpose: Each publication with its owner and whether it covers all tables
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select p.oid::pg_catalog.int8 as page_key,
  p.pubname as name,
  pg_catalog.pg_get_userbyid(p.pubowner) as owner,
  p.puballtables as all_tables
from (
  select p0.oid, p0.pubname, p0.pubowner, p0.puballtables
  from pg_catalog.pg_publication p0
  where p0.oid > $1::pg_catalog.oid
  order by p0.oid
  limit $2::pg_catalog.int4
) p
order by page_key;
