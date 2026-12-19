insert into sessions (id_hash, user_id, name, email, method, id_token, credential, created_at, expires_at, last_seen_at)
values (:idHash, :userId, :name, :email, :method, :idToken, :credential, :now, :expiresAt, :now)
