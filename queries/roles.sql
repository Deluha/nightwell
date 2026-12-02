-- query: roles
-- purpose: Each role with its superuser, row-security bypass and login flags
-- min-server-version: 150000
-- page: keyset
-- deparse: false

select r.oid::pg_catalog.int8 as page_key,
  r.rolname as name,
  r.rolsuper as superuser,
  r.rolbypassrls as bypass_rls,
  r.rolcanlogin as can_login
from (
  select r0.oid, r0.rolname, r0.rolsuper, r0.rolbypassrls, r0.rolcanlogin
  from pg_catalog.pg_roles r0
  where r0.oid > $1::pg_catalog.oid
  order by r0.oid
  limit $2::pg_catalog.int4
) r
order by page_key;
