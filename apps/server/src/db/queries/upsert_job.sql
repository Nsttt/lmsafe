insert into jobs (
  id, type, reason, status, repo_id, revision, sha, store_id, src_store_id, total_bytes,
  done_bytes, error, auto_repair, position, retried_by, created_at, updated_at, started_at,
  finished_at
)
values (
  :id, :type, :reason, :status, :repoId, :revision, :sha, :storeId, :srcStoreId, :totalBytes,
  :doneBytes, :error, :autoRepair, :position, :retriedBy, :createdAt, :updatedAt, :startedAt,
  :finishedAt
)
on conflict (id) do update set
  status = excluded.status,
  sha = excluded.sha,
  store_id = excluded.store_id,
  src_store_id = excluded.src_store_id,
  total_bytes = excluded.total_bytes,
  done_bytes = excluded.done_bytes,
  error = excluded.error,
  auto_repair = excluded.auto_repair,
  position = excluded.position,
  retried_by = excluded.retried_by,
  updated_at = excluded.updated_at,
  started_at = excluded.started_at,
  finished_at = excluded.finished_at
