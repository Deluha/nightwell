-- nightwell_scanner: a least-privilege role for Nightwell scans.
--
-- Run it once as the project owner, naming the day the role stops working:
--
--   psql -v valid_until='2027-01-31' -f sql/scanner-role.sql "<owner connection string>"
--
-- The file holds no password. Afterwards set one yourself in psql, so it never enters a file or a
-- shell history:
--
--   \password nightwell_scanner
--
-- The role may log in, with at most two connections, and cannot create objects or roles. It is
-- read-only by default and ends a long statement, a long lock wait and an idle transaction. It is
-- granted usage on a schema and a SELECT on named columns only where the schema, the table and the column exist. After each
-- grant the file checks the result and prints a NOTICE, 'granted:' or 'not granted:', so the output
-- shows which grants took effect (PostgreSQL only warns when the grantor lacks grant option). A step
-- the running user may not run prints 'not granted' and the file goes on. A failed create role stops
-- the file (ON_ERROR_STOP). There is no table-level SELECT, no ALL, no default privileges, and never
-- the column of a secret or a decrypted view.
--
-- This file changes nothing else. Granting bypassrls to the role is an opt-in this file does not
-- make; if you grant it, every Nightwell output warns about it.

\set ON_ERROR_STOP on

create role nightwell_scanner login noinherit nosuperuser nocreatedb nocreaterole nobypassrls
  noreplication connection limit 2 valid until :'valid_until';

alter role nightwell_scanner set default_transaction_read_only = on;
alter role nightwell_scanner set statement_timeout = '15s';
alter role nightwell_scanner set lock_timeout = '1s';
alter role nightwell_scanner set idle_in_transaction_session_timeout = '30s';

do $grant$
begin
  execute format('grant connect on database %I to nightwell_scanner', current_database());
  if exists (
    select 1
    from pg_catalog.pg_database d
    cross join pg_catalog.aclexplode(d.datacl) x
    where d.datname = current_database() and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'CONNECT'
  ) then
    raise notice 'granted: connect on this database';
  else
    raise notice 'not granted: connect on this database';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): connect on this database';
end
$grant$;

do $grant$
begin
  if exists (select 1 from pg_catalog.pg_namespace where nspname = 'cron') then
    grant usage on schema cron to nightwell_scanner;
    if exists (
      select 1
      from pg_catalog.pg_namespace s
      cross join pg_catalog.aclexplode(s.nspacl) x
      where s.nspname = 'cron' and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'USAGE'
    ) then
      raise notice 'granted: usage on schema cron';
    else
      raise notice 'not granted: usage on schema cron';
    end if;
  else
    raise notice 'skipped: schema cron does not exist';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): usage on schema cron';
end
$grant$;

do $grant$
declare
  wanted text[] := array['jobid', 'jobname', 'schedule', 'command', 'active'];
  listed text := pg_catalog.array_to_string(wanted, ', ');
  present text;
  missing text;
begin
  if pg_catalog.to_regclass('cron.job') is not null then
    select pg_catalog.string_agg(u.c, ', ' order by u.n) into present
    from pg_catalog.unnest(wanted) with ordinality as u(c, n)
    where exists (
      select 1
      from pg_catalog.pg_attribute a
      where a.attrelid = 'cron.job'::pg_catalog.regclass and a.attname = u.c
        and a.attnum > 0 and not a.attisdropped
    );
    if present is not null then
      execute pg_catalog.format('grant select (%s) on %I.%I to nightwell_scanner', present, 'cron', 'job');
    end if;
    select pg_catalog.string_agg(u.c, ', ' order by u.n) into missing
    from pg_catalog.unnest(wanted) with ordinality as u(c, n)
    where not exists (
      select 1
      from pg_catalog.pg_attribute a
      cross join pg_catalog.aclexplode(a.attacl) x
      where a.attrelid = 'cron.job'::pg_catalog.regclass and a.attname = u.c
        and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'SELECT'
    );
    if missing is null then
      raise notice 'granted: select on cron.job (%)', listed;
    elsif missing = listed then
      raise notice 'not granted: select on cron.job (%)', listed;
    else
      raise notice 'not granted: select on cron.job (columns not granted: %)', missing;
    end if;
  else
    raise notice 'skipped: table cron.job does not exist';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): select on cron.job (%)', listed;
end
$grant$;

do $grant$
begin
  if exists (select 1 from pg_catalog.pg_namespace where nspname = 'vault') then
    grant usage on schema vault to nightwell_scanner;
    if exists (
      select 1
      from pg_catalog.pg_namespace s
      cross join pg_catalog.aclexplode(s.nspacl) x
      where s.nspname = 'vault' and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'USAGE'
    ) then
      raise notice 'granted: usage on schema vault';
    else
      raise notice 'not granted: usage on schema vault';
    end if;
  else
    raise notice 'skipped: schema vault does not exist';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): usage on schema vault';
end
$grant$;

do $grant$
declare
  wanted text[] := array['id', 'name', 'created_at', 'updated_at'];
  listed text := pg_catalog.array_to_string(wanted, ', ');
  present text;
  missing text;
begin
  if pg_catalog.to_regclass('vault.secrets') is not null then
    select pg_catalog.string_agg(u.c, ', ' order by u.n) into present
    from pg_catalog.unnest(wanted) with ordinality as u(c, n)
    where exists (
      select 1
      from pg_catalog.pg_attribute a
      where a.attrelid = 'vault.secrets'::pg_catalog.regclass and a.attname = u.c
        and a.attnum > 0 and not a.attisdropped
    );
    if present is not null then
      execute pg_catalog.format('grant select (%s) on %I.%I to nightwell_scanner', present, 'vault', 'secrets');
    end if;
    select pg_catalog.string_agg(u.c, ', ' order by u.n) into missing
    from pg_catalog.unnest(wanted) with ordinality as u(c, n)
    where not exists (
      select 1
      from pg_catalog.pg_attribute a
      cross join pg_catalog.aclexplode(a.attacl) x
      where a.attrelid = 'vault.secrets'::pg_catalog.regclass and a.attname = u.c
        and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'SELECT'
    );
    if missing is null then
      raise notice 'granted: select on vault.secrets (%)', listed;
    elsif missing = listed then
      raise notice 'not granted: select on vault.secrets (%)', listed;
    else
      raise notice 'not granted: select on vault.secrets (columns not granted: %)', missing;
    end if;
  else
    raise notice 'skipped: table vault.secrets does not exist';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): select on vault.secrets (%)', listed;
end
$grant$;

do $grant$
begin
  if exists (select 1 from pg_catalog.pg_namespace where nspname = 'storage') then
    grant usage on schema storage to nightwell_scanner;
    if exists (
      select 1
      from pg_catalog.pg_namespace s
      cross join pg_catalog.aclexplode(s.nspacl) x
      where s.nspname = 'storage' and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'USAGE'
    ) then
      raise notice 'granted: usage on schema storage';
    else
      raise notice 'not granted: usage on schema storage';
    end if;
  else
    raise notice 'skipped: schema storage does not exist';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): usage on schema storage';
end
$grant$;

do $grant$
declare
  wanted text[] := array['id', 'name', 'public'];
  listed text := pg_catalog.array_to_string(wanted, ', ');
  present text;
  missing text;
begin
  if pg_catalog.to_regclass('storage.buckets') is not null then
    select pg_catalog.string_agg(u.c, ', ' order by u.n) into present
    from pg_catalog.unnest(wanted) with ordinality as u(c, n)
    where exists (
      select 1
      from pg_catalog.pg_attribute a
      where a.attrelid = 'storage.buckets'::pg_catalog.regclass and a.attname = u.c
        and a.attnum > 0 and not a.attisdropped
    );
    if present is not null then
      execute pg_catalog.format('grant select (%s) on %I.%I to nightwell_scanner', present, 'storage', 'buckets');
    end if;
    select pg_catalog.string_agg(u.c, ', ' order by u.n) into missing
    from pg_catalog.unnest(wanted) with ordinality as u(c, n)
    where not exists (
      select 1
      from pg_catalog.pg_attribute a
      cross join pg_catalog.aclexplode(a.attacl) x
      where a.attrelid = 'storage.buckets'::pg_catalog.regclass and a.attname = u.c
        and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'SELECT'
    );
    if missing is null then
      raise notice 'granted: select on storage.buckets (%)', listed;
    elsif missing = listed then
      raise notice 'not granted: select on storage.buckets (%)', listed;
    else
      raise notice 'not granted: select on storage.buckets (columns not granted: %)', missing;
    end if;
  else
    raise notice 'skipped: table storage.buckets does not exist';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): select on storage.buckets (%)', listed;
end
$grant$;

do $grant$
begin
  if exists (select 1 from pg_catalog.pg_namespace where nspname = 'pgmq') then
    grant usage on schema pgmq to nightwell_scanner;
    if exists (
      select 1
      from pg_catalog.pg_namespace s
      cross join pg_catalog.aclexplode(s.nspacl) x
      where s.nspname = 'pgmq' and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'USAGE'
    ) then
      raise notice 'granted: usage on schema pgmq';
    else
      raise notice 'not granted: usage on schema pgmq';
    end if;
  else
    raise notice 'skipped: schema pgmq does not exist';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): usage on schema pgmq';
end
$grant$;

do $grant$
declare
  wanted text[] := array['queue_name', 'is_partitioned', 'is_unlogged'];
  listed text := pg_catalog.array_to_string(wanted, ', ');
  present text;
  missing text;
begin
  if pg_catalog.to_regclass('pgmq.meta') is not null then
    select pg_catalog.string_agg(u.c, ', ' order by u.n) into present
    from pg_catalog.unnest(wanted) with ordinality as u(c, n)
    where exists (
      select 1
      from pg_catalog.pg_attribute a
      where a.attrelid = 'pgmq.meta'::pg_catalog.regclass and a.attname = u.c
        and a.attnum > 0 and not a.attisdropped
    );
    if present is not null then
      execute pg_catalog.format('grant select (%s) on %I.%I to nightwell_scanner', present, 'pgmq', 'meta');
    end if;
    select pg_catalog.string_agg(u.c, ', ' order by u.n) into missing
    from pg_catalog.unnest(wanted) with ordinality as u(c, n)
    where not exists (
      select 1
      from pg_catalog.pg_attribute a
      cross join pg_catalog.aclexplode(a.attacl) x
      where a.attrelid = 'pgmq.meta'::pg_catalog.regclass and a.attname = u.c
        and x.grantee = 'nightwell_scanner'::pg_catalog.regrole::pg_catalog.oid and x.privilege_type = 'SELECT'
    );
    if missing is null then
      raise notice 'granted: select on pgmq.meta (%)', listed;
    elsif missing = listed then
      raise notice 'not granted: select on pgmq.meta (%)', listed;
    else
      raise notice 'not granted: select on pgmq.meta (columns not granted: %)', missing;
    end if;
  else
    raise notice 'skipped: table pgmq.meta does not exist';
  end if;
exception when insufficient_privilege then
  raise notice 'not granted (insufficient privilege): select on pgmq.meta (%)', listed;
end
$grant$;
