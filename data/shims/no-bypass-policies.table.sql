do @tag@
begin
  if pg_catalog.to_regclass(@name@) is null then
    raise warning 'shim @id@: table % does not exist, so it got no policy and stays closed to service_role', @name@;
  else
    create policy nightwell_service_role on @table@ for all to service_role using (true) with check (true);
    comment on policy nightwell_service_role on @table@ is 'nightwell-shim:@id@:@version@';
  end if;
end
@tag@;
