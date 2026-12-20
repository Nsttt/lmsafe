alter table archives add column disk_bytes integer not null default 0;
alter table archives add column n_packed integer not null default 0;
-- Nothing is packed yet, so every archive takes on disk exactly what it holds.
update archives set disk_bytes = size_bytes;
create table new_jobs (
  id text primary key,
  type text not null check (type in ('download', 'move', 'verify', 'pack', 'unpack')),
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
insert into new_jobs (rowid, id, type, reason, status, repo_id, revision, sha, store_id, src_store_id, total_bytes, done_bytes, error, auto_repair, position, retried_by, created_at, updated_at, started_at, finished_at) select rowid, id, type, reason, status, repo_id, revision, sha, store_id, src_store_id, total_bytes, done_bytes, error, auto_repair, position, retried_by, created_at, updated_at, started_at, finished_at from jobs;
drop table jobs;
alter table new_jobs rename to jobs;
create index jobs_status on jobs (status);
