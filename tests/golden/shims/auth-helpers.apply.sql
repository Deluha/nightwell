-- Nightwell shim: auth-helpers (auth helper functions).
--
-- WARNING: these functions trust the request settings. Anyone who can run SQL as the login or
-- stand-in role can impersonate any user, so row security under the shims protects only when
-- untrusted parties cannot reach SQL.
--
-- Stands in for: the functions auth.uid(), auth.role(), auth.email() and auth.jwt() of
-- Supabase Auth.
--
-- Grants: usage on schema auth and execute on the four functions to anon, authenticated and service_role; execute is revoked from PUBLIC.
--
-- Contract, in every transaction:
--   1. The application verifies the token itself.
--   2. set local role authenticated (or anon), from a login role that does not inherit it.
--   3. select set_config('request.jwt.claims', <verified claims as JSON>, true)
--   The settings request.jwt.claim and request.jwt.claim.<name> must be unset, because the helpers
--   read them first and they win over the claims document.
--
--   Policies are not enforced for the table owner (unless row security is forced), superusers
--   or roles that bypass row security.
--   The subject of the claims must be the old user id.
--   A malformed claims document raises an error.
--
-- Does not do:
--   It authenticates nobody, stores no file and delivers no message.
--   It sets no request setting: code that reads request.jwt.claim.<name> itself sees nothing.
--   The empty search path of the functions stops the planner from inlining them.
--   PostgreSQL does not track calls inside function bodies held as text, so removal cannot list
--   those.
--
-- Tested:
--   Run as a superuser.
--   Run with: psql -v ON_ERROR_STOP=1 -f <file>
--   Tested as a superuser on PostgreSQL 17 only.
--
-- Source and licence:
--   Adapted from supabase/auth at commit 0725a1d90cd9fbbb2a26f3baf18afd400a436f66, read
--   2026-12-28: migrations/20220224000811_update_auth_functions.up.sql (uid, role, email) and
--   migrations/20220531120530_add_auth_jwt_function.up.sql (jwt).
--   Changed: the schema placeholder is written as auth; each function has security invoker and
--   an empty search path, with current_setting and the types qualified by pg_catalog; the
--   function comments are replaced by the shim's marker; owner and execute grants are added.
--
--   MIT License
--
--   Copyright (c) 2021-2025 Supabase <support@supabase.com>
--
--   Permission is hereby granted, free of charge, to any person obtaining a copy
--   of this software and associated documentation files (the "Software"), to deal
--   in the Software without restriction, including without limitation the rights
--   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
--   copies of the Software, and to permit persons to whom the Software is
--   furnished to do so, subject to the following conditions:
--
--   The above copyright notice and this permission notice shall be included in all
--   copies or substantial portions of the Software.
--
--   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
--   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
--   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
--   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
--   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
--   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
--   SOFTWARE.

begin;

-- Refuse, changing nothing, when an object this file creates already exists and is not this shim's own.
-- to_regclass raises on a function's name with a qualified argument type, so it sees table names only.
do $nightwell$
declare
  problems pg_catalog.text;
begin
  with wanted(kind, name) as (
    values
      ('schema', 'auth'),
      ('function', 'auth.uid()'),
      ('function', 'auth.role()'),
      ('function', 'auth.email()'),
      ('function', 'auth.jwt()')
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
  where coalesce(f.marker, '') !~ '^nightwell-shim:auth-helpers:[0-9]+$';
  if problems is not null then
    raise exception 'refused, nothing was changed: not created by shim auth-helpers: %', problems;
  end if;
end
$nightwell$;

create schema if not exists auth authorization nightwell_shim_owner;
grant usage on schema auth to anon, authenticated, service_role;

create or replace function auth.uid() returns pg_catalog.uuid
language sql stable security invoker set search_path = ''
as $$
  select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    (nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub')
  )::pg_catalog.uuid
$$;

create or replace function auth.role() returns pg_catalog.text
language sql stable security invoker set search_path = ''
as $$
  select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
    (nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'role')
  )::pg_catalog.text
$$;

create or replace function auth.email() returns pg_catalog.text
language sql stable security invoker set search_path = ''
as $$
  select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.email', true), ''),
    (nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'email')
  )::pg_catalog.text
$$;

create or replace function auth.jwt() returns pg_catalog.jsonb
language sql stable security invoker set search_path = ''
as $$
  select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')
  )::pg_catalog.jsonb
$$;

alter function auth.uid() owner to nightwell_shim_owner;
alter function auth.role() owner to nightwell_shim_owner;
alter function auth.email() owner to nightwell_shim_owner;
alter function auth.jwt() owner to nightwell_shim_owner;
revoke all on function auth.uid(), auth.role(), auth.email(), auth.jwt() from public;
grant execute on function auth.uid(), auth.role(), auth.email(), auth.jwt() to anon, authenticated, service_role;

comment on schema auth is 'nightwell-shim:auth-helpers:1';
comment on function auth.uid() is 'nightwell-shim:auth-helpers:1';
comment on function auth.role() is 'nightwell-shim:auth-helpers:1';
comment on function auth.email() is 'nightwell-shim:auth-helpers:1';
comment on function auth.jwt() is 'nightwell-shim:auth-helpers:1';

commit;
