-- Make room by forgetting the oldest registrations that never got a grant.
-- Approved clients (with a grant) are never evicted.
delete from oauth_clients
where id in (
  select c.id
  from oauth_clients c
  where not exists (select 1 from api_tokens t where t.client_id = c.id)
  order by c.created_at
  limit :count
)
