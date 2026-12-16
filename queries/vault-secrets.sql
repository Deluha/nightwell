-- query: vault-secrets
-- purpose: The name of each Vault secret; never the secret
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: field-cap
-- requires: vault.secrets (name)

select case when pg_catalog.octet_length(s.name) <= $1::pg_catalog.int4 then s.name end as name,
  coalesce(pg_catalog.octet_length(s.name) > $1::pg_catalog.int4, false) as over_cap
from only vault.secrets s
order by s.name;
