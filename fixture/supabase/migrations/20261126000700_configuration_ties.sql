-- Cellarbook configuration ties: a Wrappers foreign server and a pgsodium security label.
-- Synthetic demo for Nightwell: no option, key or value here is a credential.

-- ---------------------------------------------------------------------------------------------------
-- Wrappers foreign server
-- ---------------------------------------------------------------------------------------------------

-- planted: db.wrappers-server-hello (tie) — foreign server on a Wrappers foreign data wrapper (the handler and validator belong to the wrappers extension)
-- No options and no credentials; nothing is ever queried through it.
create foreign data wrapper cellar_hello_wrapper
  handler extensions.hello_world_fdw_handler
  validator extensions.hello_world_fdw_validator;

create server cellar_hello_server
  foreign data wrapper cellar_hello_wrapper;

-- ---------------------------------------------------------------------------------------------------
-- pgsodium security label
-- ---------------------------------------------------------------------------------------------------

create extension if not exists pgsodium;

-- A schema that is not exposed through the API: the label creates a view, a function and a trigger in
-- the schema of the labelled table.
create schema private;

create table private.sealed_notes (
  id bigint generated always as identity primary key,
  bottle_id bigint not null references public.bottles (id) on delete cascade,
  note text not null
);

-- planted: db.seclabel-pgsodium-column (tie) — pgsodium security label on a column of a private table; the key id is the nil UUID, not a key
security label for pgsodium on column private.sealed_notes.note
  is 'ENCRYPT WITH KEY ID 00000000-0000-0000-0000-000000000000';

-- ---------------------------------------------------------------------------------------------------
-- Vault read from a routine
-- ---------------------------------------------------------------------------------------------------

-- planted: db.vault-decrypted-read-function (tie) — routine reading vault.decrypted_secrets
-- Reports only whether the secret exists; the routine is in the private schema, which the API does not expose.
create function private.restock_token_present()
returns boolean
language plpgsql
stable
as $$
begin
  return exists (select 1 from vault.decrypted_secrets where name = 'restock_token');
end;
$$;
