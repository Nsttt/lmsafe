-- Swap in a new access + refresh token pair, only if the presented refresh
-- token is still the current one (a concurrent refresh loses).
update api_tokens
set
  token_hash = :tokenHash,
  refresh_hash = :refreshHash,
  expires_at = :expiresAt,
  refresh_expires_at = :refreshExpiresAt
where id = :id and refresh_hash = :oldRefreshHash
returning id
