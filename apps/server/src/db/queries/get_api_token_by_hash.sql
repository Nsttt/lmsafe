select
  id,
  name,
  read_only = 1 as "readOnly",
  expires_at as "expiresAt",
  last_used_at as "lastUsedAt"
from api_tokens
where token_hash = :tokenHash
