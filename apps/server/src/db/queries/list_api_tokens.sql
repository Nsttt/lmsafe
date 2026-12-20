select
  id,
  name,
  prefix,
  read_only = 1 as "readOnly",
  created_by as "createdBy",
  client_id is not null as "oauth",
  refresh_expires_at as "refreshExpiresAt",
  created_at as "createdAt",
  last_used_at as "lastUsedAt"
from api_tokens
order by created_at desc, id
