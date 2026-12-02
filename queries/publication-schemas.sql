-- query: publication-schemas
-- purpose: Each schema in each publication, paged by the publication
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select k.pnpubid::pg_catalog.int8 as page_key,
  p.pubname as publication_name,
  n.nspname as schema_name
from (
  select pn0.pnpubid
  from pg_catalog.pg_publication_namespace pn0
  where pn0.pnpubid > $1::pg_catalog.oid
  group by pn0.pnpubid
  order by pn0.pnpubid
  limit $2::pg_catalog.int4
) k
join pg_catalog.pg_publication p on p.oid = k.pnpubid
join pg_catalog.pg_publication_namespace pn on pn.pnpubid = k.pnpubid
join pg_catalog.pg_namespace n on n.oid = pn.pnnspid
order by page_key, schema_name;
