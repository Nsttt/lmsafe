create table oauth_clients (
  id text primary key,
  name text not null,
  -- JSON array of the exact redirect URIs the client registered
  redirect_uris text not null check (json_valid(redirect_uris)),
  client_uri text,
  created_at text not null
) strict;
create table api_tokens (
  id text primary key,
  name text not null,
  token_hash text not null unique,
  -- first characters of a Settings token, to tell them apart (null for OAuth grants)
  prefix text,
  -- read-only access can look but never start, change or delete anything
  read_only integer not null default 0 check (read_only in (0, 1)),
  -- the signed-in user who created the token or approved the client
  created_by text not null,
  -- OAuth grants: the client, when the access token expires, and the rotating
  -- refresh token (the grant ends when that expires unused)
  client_id text references oauth_clients (id) on delete cascade,
  expires_at text,
  refresh_hash text unique,
  refresh_expires_at text,
  created_at text not null,
  last_used_at text
) strict;
create table spent_refresh_tokens (
  refresh_hash text primary key,
  grant_id text not null references api_tokens (id) on delete cascade,
  spent_at text not null
) strict;
create index api_tokens_client on api_tokens (client_id);
create index spent_refresh_tokens_grant on spent_refresh_tokens (grant_id);
