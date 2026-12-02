-- query: role-settings
-- purpose: Each per-role and per-database setting; page_key is the role's object identifier plus one so that the all-roles row can follow the first page
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select (s.setrole::pg_catalog.int8 + 1) as page_key,
  r.rolname as role_name,
  d.datname as database_name,
  s.setconfig as settings
from (
  select s0.setrole
  from pg_catalog.pg_db_role_setting s0
  where s0.setrole::pg_catalog.int8 + 1 > $1::pg_catalog.oid::pg_catalog.int8
  group by s0.setrole
  order by s0.setrole
  limit $2::pg_catalog.int4
) p
join pg_catalog.pg_db_role_setting s on s.setrole = p.setrole
left join pg_catalog.pg_roles r on r.oid = s.setrole
left join pg_catalog.pg_database d on d.oid = s.setdatabase
order by page_key, database_name;
