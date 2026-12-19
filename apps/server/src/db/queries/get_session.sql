select
  user_id as "userId",
  name,
  email,
  method,
  id_token as "idToken",
  credential,
  expires_at as "expiresAt",
  last_seen_at as "lastSeenAt"
from sessions
where id_hash = :idHash and expires_at > :now
