-- query: relation-check
-- purpose: Whether a relation outside the system catalogs is a plain table without inheritance children or partitions, with the listed columns, whether the role may read them, and whether row security would apply to the role
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: required-relation

select t.c_oid is not null as present,
  coalesce(
    pg_catalog.has_schema_privilege(current_user, t.n_oid, 'USAGE')
    and not exists (
      select 1
      from pg_catalog.unnest($3::pg_catalog.text[]) as want(name)
      join pg_catalog.pg_attribute a on a.attrelid = t.c_oid and a.attname = want.name
      where not pg_catalog.has_column_privilege(current_user, t.c_oid, a.attnum, 'SELECT')
    ),
    false
  ) as readable,
  coalesce(
    t.relrowsecurity
    and not exists (
      select 1
      from pg_catalog.pg_roles r
      where r.rolname = current_user and (r.rolsuper or r.rolbypassrls)
    )
    and not (
      t.relowner = (select r2.oid from pg_catalog.pg_roles r2 where r2.rolname = current_user)
      and not t.relforcerowsecurity
    ),
    false
  ) as row_security_applies
from (select 1 as one) s
left join (
  select c.oid as c_oid, n.oid as n_oid, c.relrowsecurity, c.relowner, c.relforcerowsecurity
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1::pg_catalog.text and c.relname = $2::pg_catalog.text
    and c.relkind = 'r' and not c.relhassubclass
    and not exists (
      select 1
      from pg_catalog.unnest($3::pg_catalog.text[]) as need(name)
      where not exists (
        select 1
        from pg_catalog.pg_attribute b
        where b.attrelid = c.oid and b.attname = need.name and b.attnum > 0 and not b.attisdropped
      )
    )
) t on true;
