delete from api_tokens
where token_hash = :secretHash or refresh_hash = :secretHash
returning id
