-- query: role-settings
-- purpose: Each per-role and per-database setting that applies to the current database; page_key is the role's object identifier plus one so that the all-roles row can follow the first page
-- min-server-version: 150000
-- page: keyset
-- deparse: false
-- params: field-cap

select (s.setrole::pg_catalog.int8 + 1) as page_key,
  r.rolname as role_name,
  d.datname as database_name,
  array(
    select e.setting
    from pg_catalog.unnest(s.setconfig) as e(setting)
    where pg_catalog.octet_length(e.setting) <= $3::pg_catalog.int4
  ) as settings,
  exists(
    select 1
    from pg_catalog.unnest(s.setconfig) as x(setting)
    where pg_catalog.octet_length(x.setting) > $3::pg_catalog.int4
  ) as over_cap
from (
  select s0.setrole
  from pg_catalog.pg_db_role_setting s0
  where s0.setrole::pg_catalog.int8 + 1 > $1::pg_catalog.oid::pg_catalog.int8
    and (
      s0.setdatabase = 0
      or s0.setdatabase in (
        select d0.oid from pg_catalog.pg_database d0 where d0.datname = pg_catalog.current_database()
      )
    )
  group by s0.setrole
  order by s0.setrole
  limit $2::pg_catalog.int4
) p
join pg_catalog.pg_db_role_setting s on s.setrole = p.setrole
left join pg_catalog.pg_roles r on r.oid = s.setrole
left join pg_catalog.pg_database d on d.oid = s.setdatabase
where s.setdatabase = 0 or d.datname = pg_catalog.current_database()
order by page_key, database_name;
