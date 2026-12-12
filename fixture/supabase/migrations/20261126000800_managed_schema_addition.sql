-- Cellarbook managed-schema addition: one function a person added to a schema the platform manages.
-- Synthetic demo for Nightwell: no value here is a credential.

-- ---------------------------------------------------------------------------------------------------
-- A user-added function in the extensions schema
-- ---------------------------------------------------------------------------------------------------

-- planted: db.managed-schema-user-function (tie) — a function added to the extensions schema, with execute granted to a platform role; the platform inventory does not list it
create function extensions.cellar_label_checksum(label text)
returns text
language sql
immutable
set search_path = ''
as $$
  select pg_catalog.md5(label)
$$;

grant execute on function extensions.cellar_label_checksum(text) to supabase_storage_admin;
