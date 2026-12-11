-- query: role-settings
-- purpose: Each per-role and per-database setting that applies to the current database; page_key is the role's object identifier plus one so that the all-roles row can follow the first page
-- min-server-version: 150000
-- page: keyset
-- deparse: false
-- params: field-cap

select (s.setrole::pg_catalog.int8 + 1) as page_key,
  r.rolname as role_name,
  d.datname as database_name,
  k.kept as settings,
  coalesce(
    (select pg_catalog.sum(pg_catalog.octet_length(x.setting)) from pg_catalog.unnest(s.setconfig) as x(setting))
      > coalesce((select pg_catalog.sum(pg_catalog.octet_length(y.setting)) from pg_catalog.unnest(k.kept) as y(setting)), 0),
    false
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
cross join lateral (
  select array(
    select t.setting
    from (
      select e.setting, e.ord,
        pg_catalog.sum(pg_catalog.octet_length(e.setting)) over (order by pg_catalog.octet_length(e.setting), e.ord) as running
      from pg_catalog.unnest(s.setconfig) with ordinality as e(setting, ord)
      where pg_catalog.octet_length(e.setting) <= $3::pg_catalog.int4
    ) t
    where t.running <= $3::pg_catalog.int4
    order by t.ord
  ) as kept
  offset 0
) k
where s.setdatabase = 0 or d.datname = pg_catalog.current_database()
order by page_key, database_name;
