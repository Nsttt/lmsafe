-- LMSafe schema. Edit this file, then run `pnpm db:new <name>` to write the
-- migration and `pnpm db:dev` to apply it to the dev database.
--
-- Each archived model directory also carries a `.lmsafe.json` metadata file, which
-- is the source of truth for what an archive contains; the `archives` table is
-- a rebuildable cache of it (see store import).

-- Key/value app settings (e.g. the HF token set from the UI).
create table settings (
  key text primary key,
  value text not null
) strict;

-- Data stores: directories that hold archived models.
create table stores (
  id text primary key,
  name text not null unique,
  path text not null unique,
  is_default integer not null default 0 check (is_default in (0, 1)),
  created_at text not null
) strict;

create unique index stores_single_default on stores (is_default) where is_default = 1;

create table archives (
  repo_id text primary key,
  revision text not null,
  sha text not null,
  store_id text not null references stores (id),
  path text not null,
  -- sum of the selected files' sizes
  total_bytes integer not null default 0,
  -- bytes of selected files fully on disk
  size_bytes integer not null default 0,
  n_files integer not null default 0,
  n_downloaded integer not null default 0,
  complete integer not null default 0 check (complete in (0, 1)),
  full_snapshot integer not null default 1 check (full_snapshot in (0, 1)),
  archived_at text not null,
  updated_at text not null,
  last_checked text,
  remote_sha text,
  update_available integer not null default 0 check (update_available in (0, 1)),
  -- JSON array of paths that failed the last verification
  bad_files text not null default '[]' check (json_valid(bad_files)),
  -- JSON array of bad paths already auto-repaired once (never auto-retried again)
  repair_attempted text not null default '[]' check (json_valid(repair_attempted)),
  verified_at text,
  pipeline_tag text,
  library_name text
) strict;

create index archives_store on archives (store_id);

create table jobs (
  id text primary key,
  type text not null check (type in ('download', 'move', 'verify')),
  reason text check (reason in ('archive', 'update', 'repair', 'add-files')),
  status text not null check (
    status in ('queued', 'running', 'paused', 'done', 'error', 'retried', 'cancelled')
  ),
  repo_id text not null,
  revision text not null,
  sha text,
  store_id text,
  src_store_id text,
  total_bytes integer not null default 0,
  done_bytes integer not null default 0,
  error text,
  -- verify jobs: delete + re-download files that fail the hash (once)
  auto_repair integer not null default 0 check (auto_repair in (0, 1)),
  -- scheduling order within the queue; lower runs first
  position real not null,
  retried_by text,
  created_at text not null,
  updated_at text not null,
  started_at text,
  finished_at text
) strict;

create index jobs_status on jobs (status);

-- Cached local file hashes, so verification does not re-hash unchanged files.
-- Invalidated when size or mtime change.
create table file_hashes (
  repo_id text not null,
  path text not null,
  size integer not null,
  mtime_ms real not null,
  algo text not null check (algo in ('sha256', 'gitblob')),
  hash text not null,
  primary key (repo_id, path)
) strict;

-- Login sessions. The cookie holds a random id; only its sha256 is stored.
create table sessions (
  id_hash text primary key,
  user_id text not null,
  name text not null,
  email text,
  method text not null check (method in ('oidc', 'local')),
  -- kept for RP-initiated logout (id_token_hint)
  id_token text,
  -- password sessions: fingerprint of the password that issued them; the session
  -- is valid only while that password is still the current one
  credential text,
  created_at text not null,
  expires_at text not null,
  last_seen_at text not null
) strict;

create index sessions_expires on sessions (expires_at);
