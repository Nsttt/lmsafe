insert into api_tokens (
  id, name, token_hash, read_only, created_by, client_id, expires_at, refresh_hash,
  refresh_expires_at, created_at
)
values (
  :id, :name, :tokenHash, :readOnly, :createdBy, :clientId, :expiresAt, :refreshHash,
  :refreshExpiresAt, :createdAt
)
