select
  id,
  name,
  redirect_uris as "redirectUris",
  client_uri as "clientUri"
from oauth_clients
where id = :id
