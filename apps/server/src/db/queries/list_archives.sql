select
  a.repo_id as "repoId",
  a.revision,
  a.sha,
  a.store_id as "storeId",
  s.name as "storeName",
  a.path,
  a.total_bytes as "totalBytes",
  a.size_bytes as "sizeBytes",
  a.disk_bytes as "diskBytes",
  a.n_files as "nFiles",
  a.n_downloaded as "nDownloaded",
  a.n_packed as "nPacked",
  a.complete = 1 as "complete",
  a.full_snapshot = 1 as "fullSnapshot",
  a.archived_at as "archivedAt",
  a.updated_at as "updatedAt",
  a.last_checked as "lastChecked",
  a.remote_sha as "remoteSha",
  a.update_available = 1 as "updateAvailable",
  a.bad_files as "badFiles",
  a.repair_attempted as "repairAttempted",
  a.verified_at as "verifiedAt",
  a.pipeline_tag as "pipelineTag",
  a.library_name as "libraryName"
from archives a
left join stores s on s.id = a.store_id
order by a.archived_at desc
