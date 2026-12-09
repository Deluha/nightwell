-- query: connecting-role
-- purpose: What the role the scan connected as can do: superuser, row-security bypass, owns user tables, can write: insert or update on a column (by a column or table grant) or delete or truncate on a table, each beyond PUBLIC
-- min-server-version: 150000
-- page: single
-- deparse: false

select r.rolsuper as superuser,
  r.rolbypassrls as bypass_rls,
  exists (
    select 1
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where c.relowner = r.oid
      and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and n.nspname <> 'pg_catalog' and n.nspname <> 'information_schema' and n.nspname !~ '^pg_toast'
  ) as owns_user_tables,
  exists (
    select 1
    from pg_catalog.pg_class c2
    join pg_catalog.pg_namespace n2 on n2.oid = c2.relnamespace
    where c2.relkind in ('r', 'p', 'v', 'm', 'f')
      and n2.nspname <> 'pg_catalog' and n2.nspname <> 'information_schema' and n2.nspname !~ '^pg_toast'
      and (
        exists (
          select 1
          from pg_catalog.pg_attribute ai
          where ai.attrelid = c2.oid and ai.attnum > 0 and not ai.attisdropped
            and pg_catalog.has_column_privilege(r.rolname, c2.oid, ai.attnum, 'INSERT')
            and not exists (
              select 1
              from pg_catalog.aclexplode(coalesce(c2.relacl, pg_catalog.acldefault('r', c2.relowner))) as pi(grantor, grantee, privilege_type, is_grantable)
              where pi.grantee = 0 and pi.privilege_type = 'INSERT'
            )
            and not exists (
              select 1
              from pg_catalog.aclexplode(ai.attacl) as pic(grantor, grantee, privilege_type, is_grantable)
              where pic.grantee = 0 and pic.privilege_type = 'INSERT'
            )
        )
        or exists (
          select 1
          from pg_catalog.pg_attribute au
          where au.attrelid = c2.oid and au.attnum > 0 and not au.attisdropped
            and pg_catalog.has_column_privilege(r.rolname, c2.oid, au.attnum, 'UPDATE')
            and not exists (
              select 1
              from pg_catalog.aclexplode(coalesce(c2.relacl, pg_catalog.acldefault('r', c2.relowner))) as pu(grantor, grantee, privilege_type, is_grantable)
              where pu.grantee = 0 and pu.privilege_type = 'UPDATE'
            )
            and not exists (
              select 1
              from pg_catalog.aclexplode(au.attacl) as puc(grantor, grantee, privilege_type, is_grantable)
              where puc.grantee = 0 and puc.privilege_type = 'UPDATE'
            )
        )
        or (pg_catalog.has_table_privilege(r.rolname, c2.oid, 'DELETE')
          and not exists (
            select 1
            from pg_catalog.aclexplode(coalesce(c2.relacl, pg_catalog.acldefault('r', c2.relowner))) as pd(grantor, grantee, privilege_type, is_grantable)
            where pd.grantee = 0 and pd.privilege_type = 'DELETE'
          ))
        or (pg_catalog.has_table_privilege(r.rolname, c2.oid, 'TRUNCATE')
          and not exists (
            select 1
            from pg_catalog.aclexplode(coalesce(c2.relacl, pg_catalog.acldefault('r', c2.relowner))) as pt(grantor, grantee, privilege_type, is_grantable)
            where pt.grantee = 0 and pt.privilege_type = 'TRUNCATE'
          ))
      )
  ) as can_write
from pg_catalog.pg_roles r
where r.rolname = current_user;
