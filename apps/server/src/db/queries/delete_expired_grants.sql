delete from api_tokens
where refresh_expires_at is not null and refresh_expires_at <= :now
