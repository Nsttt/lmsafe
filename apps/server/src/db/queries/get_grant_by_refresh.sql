select
  id,
  client_id as "clientId",
  read_only = 1 as "readOnly",
  refresh_expires_at as "refreshExpiresAt"
from api_tokens
where refresh_hash = :refreshHash
