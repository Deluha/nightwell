-- query: database-grants
-- purpose: Each privilege on the current database; one database, so one page
-- min-server-version: 150000
-- page: single
-- deparse: false

select d.datname as name,
  pg_catalog.pg_get_userbyid(a.grantor) as grantor,
  case when a.grantee = 0 then 'public' else pg_catalog.pg_get_userbyid(a.grantee) end as grantee,
  a.privilege_type as privilege,
  a.is_grantable as grantable
from pg_catalog.pg_database d
cross join lateral pg_catalog.aclexplode(
  coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))
) as a(grantor, grantee, privilege_type, is_grantable)
where d.datname = pg_catalog.current_database()
order by grantor, grantee, privilege;
