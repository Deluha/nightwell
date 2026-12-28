create policy nightwell_service_role on @table@ for all to service_role using (true) with check (true);
comment on policy nightwell_service_role on @table@ is 'nightwell-shim:@id@:@version@';
