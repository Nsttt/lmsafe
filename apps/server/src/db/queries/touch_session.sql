update sessions set last_seen_at = :now, expires_at = :expiresAt where id_hash = :idHash
