select
  id,
  type,
  reason,
  status,
  repo_id as "repoId",
  revision,
  sha,
  store_id as "storeId",
  src_store_id as "srcStoreId",
  total_bytes as "totalBytes",
  done_bytes as "doneBytes",
  error,
  auto_repair = 1 as "autoRepair",
  position,
  retried_by as "retriedBy",
  created_at as "createdAt",
  updated_at as "updatedAt",
  started_at as "startedAt",
  finished_at as "finishedAt"
from jobs
where status in ('done', 'error', 'retried', 'cancelled')
order by updated_at desc
limit :limit
