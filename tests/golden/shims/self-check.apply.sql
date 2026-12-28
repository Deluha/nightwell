-- Nightwell shim: self-check (self-check of the contract).
--
-- Stands in for: no platform object. It reports where the running session does not meet the contract of the
-- shims roles and auth-helpers.
--
-- Grants: execute on nightwell_shim.self_check to anon, authenticated, service_role, nightwell_user_login and nightwell_service_login; execute is revoked from PUBLIC.
--
-- Contract:
--   Run select * from nightwell_shim.self_check(false) at the start of a transaction and
--   self_check(true) after the claims are set. It works under either role shim, roles or
--   roles-no-bypass. It returns one row per problem found, and checks only that:
--   - the current role is a superuser or has BYPASSRLS;
--   - the login role is, or is a member of, a superuser or a role with BYPASSRLS;
--   - a table has policies, has not both row security enabled and forced, and the current or login
--     role has the privileges of its owner;
--   - one of request.jwt.claim, request.jwt.claim.sub, request.jwt.claim.role and
--     request.jwt.claim.email is set;
--   - with false, request.jwt.claims is already set; with true, it is not set, is not valid JSON, or
--     its role claim is not the current role (JSON that is not an object has no role claim);
--   - anon, authenticated, service_role or a login role can create objects in a schema that carries
--     a shim marker;
--   - a helper function is missing, or its body, security, volatility, settings, owner or marker
--     differs.
--   Under roles, service_role bypasses row security, so a correct service session always gets rows
--   saying so: the login role can switch to it, and after the switch the current role bypasses.
--
-- Does not do:
--   It authenticates nobody, stores no file and delivers no message.
--   It changes nothing and enforces nothing. It does not check grants, other role attributes, legacy
--   settings outside those four names, or row security on a table whose owner's privileges neither
--   role has. Membership is tested as MEMBER, not SET.
--   No row returned does not show that the policies are correct, or that untrusted parties cannot
--   reach SQL.
--
-- Tested:
--   Run as a superuser.
--   Run with: psql -v ON_ERROR_STOP=1 -f <file>
--   Tested as a superuser on PostgreSQL 17 only.
--
-- Source and licence:
--   Nightwell's own; no code is adapted.

begin;

-- Refuse, changing nothing, when an object this file creates already exists and is not this shim's own.
-- to_regclass raises on a function's name with a qualified argument type, so it sees table names only.
do $nightwell$
declare
  problems pg_catalog.text;
begin
  with wanted(kind, name) as (
    values
      ('function', 'nightwell_shim.self_check(pg_catalog.bool)')
  ), found as (
    select w.kind, w.name, pg_catalog.shobj_description(pg_catalog.to_regrole(w.name), 'pg_authid') as marker
    from wanted w where w.kind = 'role' and pg_catalog.to_regrole(w.name) is not null
    union all
    select w.kind, w.name, pg_catalog.obj_description(pg_catalog.to_regnamespace(w.name), 'pg_namespace')
    from wanted w where w.kind = 'schema' and pg_catalog.to_regnamespace(w.name) is not null
    union all
    select w.kind, w.name, pg_catalog.obj_description(pg_catalog.to_regprocedure(w.name), 'pg_proc')
    from wanted w where w.kind = 'function' and pg_catalog.to_regprocedure(w.name) is not null
    union all
    select w.kind, w.name, pg_catalog.obj_description(pg_catalog.to_regclass(case when w.kind = 'table' then w.name end), 'pg_class')
    from wanted w where w.kind = 'table' and pg_catalog.to_regclass(case when w.kind = 'table' then w.name end) is not null
  )
  select pg_catalog.string_agg(f.kind || ' ' || f.name, ', ' order by f.kind, f.name) into problems
  from found f
  where coalesce(f.marker, '') !~ '^nightwell-shim:self-check:[0-9]+$';
  if problems is not null then
    raise exception 'refused, nothing was changed: not created by shim self-check: %', problems;
  end if;
end
$nightwell$;

create or replace function nightwell_shim.self_check(claims_set pg_catalog.bool)
returns table (problem pg_catalog.text, detail pg_catalog.text)
language plpgsql stable security invoker set search_path = ''
as $$
#variable_conflict use_column
declare
  claims pg_catalog.text := nullif(pg_catalog.current_setting('request.jwt.claims', true), '');
  claimed_role pg_catalog.text;
begin
  return query
    select 'the current role bypasses row security'::pg_catalog.text, r.rolname::pg_catalog.text
    from pg_catalog.pg_roles r
    where r.rolname = current_user and (r.rolsuper or r.rolbypassrls);

  return query
    select 'the login role can switch to a role that bypasses row security'::pg_catalog.text, r.rolname::pg_catalog.text
    from pg_catalog.pg_roles r
    where (r.rolsuper or r.rolbypassrls) and pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER');

  return query
    select 'the current or login role owns this table, so its policies are not enforced for it'::pg_catalog.text,
      c.oid::pg_catalog.regclass::pg_catalog.text
    from pg_catalog.pg_class c
    where c.relkind in ('r', 'p') and not (c.relrowsecurity and c.relforcerowsecurity)
      and exists (select from pg_catalog.pg_policy p where p.polrelid = c.oid)
      and (pg_catalog.pg_has_role(session_user, c.relowner, 'USAGE') or pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE'));

  return query
    select 'claims are set through a legacy setting'::pg_catalog.text, s.name
    from (values ('request.jwt.claim'), ('request.jwt.claim.sub'), ('request.jwt.claim.role'),
      ('request.jwt.claim.email')) as s(name)
    where pg_catalog.current_setting(s.name, true) <> '';

  if not claims_set and claims is not null then
    return query select 'claims are set at session level'::pg_catalog.text, 'request.jwt.claims'::pg_catalog.text;
  end if;
  if claims_set and claims is null then
    return query select 'no claims are set'::pg_catalog.text, 'request.jwt.claims'::pg_catalog.text;
  end if;
  if claims_set and claims is not null then
    begin
      claimed_role := claims::pg_catalog.jsonb ->> 'role';
      if claimed_role is distinct from current_user::pg_catalog.text then
        return query select 'the role claim is not the current role'::pg_catalog.text, current_user::pg_catalog.text;
      end if;
    exception when others then
      return query select 'the claims are not valid JSON'::pg_catalog.text, 'request.jwt.claims'::pg_catalog.text;
    end;
  end if;

  return query
    select 'a stand-in or login role can create objects in a shim schema'::pg_catalog.text,
      r.rolname || ' in ' || n.nspname
    from pg_catalog.pg_roles r
    cross join pg_catalog.pg_namespace n
    where r.rolname in ('anon', 'authenticated', 'service_role', 'nightwell_user_login', 'nightwell_service_login')
      and pg_catalog.obj_description(n.oid, 'pg_namespace') ~ '^nightwell-shim:[a-z0-9-]+:[0-9]+$'
      and pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE');

  return query
    select 'a shim function is missing or was altered'::pg_catalog.text, w.schema || '.' || w.name || '()'
    from (values
      ('auth', 'uid', 'ac095537dfc32adc67fbec92f0bcfb1d4ec8712288359af2212d21f8b40d6f5f'),
      ('auth', 'role', '7d403f0788b8b7d0ac76794236b9bbac8d82df7ee3ae4688ff1da51b2b2d2878'),
      ('auth', 'email', '6e898485130e3c582d1e9d2cc02a01a7940a74a2a0dec03a1c24b7a8c00d4bf9'),
      ('auth', 'jwt', '4752588131616db4d87b754335497a7d6f19eebb586702b94ad7665ebbcb8a49')
    ) as w(schema, name, body)
    left join pg_catalog.pg_namespace n on n.nspname = w.schema
    left join pg_catalog.pg_proc p on p.pronamespace = n.oid and p.proname = w.name and p.pronargs = 0
    where p.oid is null
      or pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') <> w.body
      or p.prosecdef
      or p.provolatile <> 's'
      or p.proconfig is distinct from array['search_path=""']
      or p.proowner is distinct from pg_catalog.to_regrole('nightwell_shim_owner')::pg_catalog.oid
      or coalesce(pg_catalog.obj_description(p.oid, 'pg_proc'), '') !~ '^nightwell-shim:auth-helpers:[0-9]+$';
end
$$;

alter function nightwell_shim.self_check(pg_catalog.bool) owner to nightwell_shim_owner;
revoke all on function nightwell_shim.self_check(pg_catalog.bool) from public;
grant execute on function nightwell_shim.self_check(pg_catalog.bool)
  to anon, authenticated, service_role, nightwell_user_login, nightwell_service_login;

comment on function nightwell_shim.self_check(pg_catalog.bool) is 'nightwell-shim:self-check:1';

commit;
