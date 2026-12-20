-- Registrations that never got (or no longer hold) a grant.
delete from oauth_clients
where created_at < :before
  and not exists (select 1 from api_tokens t where t.client_id = oauth_clients.id)
