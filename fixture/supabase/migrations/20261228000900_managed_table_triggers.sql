-- Cellarbook managed-table triggers: triggers a person added to tables the platform manages, each calling
-- one function in a user schema. Synthetic demo for Nightwell: no value here is a credential.

-- The function only raises a notification, so the seed and the platform's own writes are not affected.
create function app_private.announce_cellar_event()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_catalog.pg_notify('cellar_events', tg_table_name);
  return null;
end;
$$;

-- planted: db.storage-objects-user-trigger (tie) — a trigger added to storage.objects that announces an uploaded label
create trigger announce_label_upload
  after insert on storage.objects
  for each row execute function app_private.announce_cellar_event();

-- planted: db.auth-identities-user-trigger (tie) — a trigger added to auth.identities that announces a sommelier sign-in identity
create trigger announce_sommelier_identity
  after insert on auth.identities
  for each row execute function app_private.announce_cellar_event();

-- planted: db.realtime-messages-user-trigger (tie) — a trigger added to realtime.messages that announces a pour message
create trigger announce_pour_message
  after insert on realtime.messages
  for each row execute function app_private.announce_cellar_event();
