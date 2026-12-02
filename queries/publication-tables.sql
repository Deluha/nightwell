-- query: publication-tables
-- purpose: Each table in each publication, paged by the publication
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select k.prpubid::pg_catalog.int8 as page_key,
  p.pubname as publication_name,
  n.nspname as schema_name,
  c.relname as table_name
from (
  select pr0.prpubid
  from pg_catalog.pg_publication_rel pr0
  where pr0.prpubid > $1::pg_catalog.oid
  group by pr0.prpubid
  order by pr0.prpubid
  limit $2::pg_catalog.int4
) k
join pg_catalog.pg_publication p on p.oid = k.prpubid
join pg_catalog.pg_publication_rel pr on pr.prpubid = k.prpubid
join pg_catalog.pg_class c on c.oid = pr.prrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
order by page_key, schema_name, table_name;
