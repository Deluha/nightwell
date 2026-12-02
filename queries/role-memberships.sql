-- query: role-memberships
-- purpose: Each role membership, paged by the member
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select distinct m.member::pg_catalog.int8 as page_key,
  mr.rolname as member_name,
  gr.rolname as role_name
from (
  select am0.member
  from pg_catalog.pg_auth_members am0
  where am0.member > $1::pg_catalog.oid
  group by am0.member
  order by am0.member
  limit $2::pg_catalog.int4
) m
join pg_catalog.pg_auth_members am on am.member = m.member
join pg_catalog.pg_roles mr on mr.oid = am.member
join pg_catalog.pg_roles gr on gr.oid = am.roleid
order by page_key, role_name;
