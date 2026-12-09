-- query: vault-secrets
-- purpose: The name of each Vault secret; never the secret
-- min-server-version: 150000
-- page: single
-- deparse: false
-- requires: vault.secrets (name)

select s.name as name
from vault.secrets s
order by s.name;
