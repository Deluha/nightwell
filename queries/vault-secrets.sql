-- query: vault-secrets
-- purpose: The id and name of each Vault secret; never the secret
-- min-server-version: 150000
-- page: single
-- deparse: false
-- requires: vault.secrets (id, name)

select s.id as id,
  s.name as name
from vault.secrets s
order by s.id;
