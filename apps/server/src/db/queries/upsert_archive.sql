insert into archives (
  repo_id, revision, sha, store_id, path, total_bytes, size_bytes, disk_bytes, n_files,
  n_downloaded, n_packed, complete, full_snapshot, archived_at, updated_at, pipeline_tag,
  library_name
)
values (
  :repoId, :revision, :sha, :storeId, :path, :totalBytes, :sizeBytes, :diskBytes, :nFiles,
  :nDownloaded, :nPacked, :complete, :fullSnapshot, :now, :now, :pipelineTag, :libraryName
)
on conflict (repo_id) do update set
  revision = excluded.revision,
  sha = excluded.sha,
  store_id = excluded.store_id,
  path = excluded.path,
  total_bytes = excluded.total_bytes,
  size_bytes = excluded.size_bytes,
  disk_bytes = excluded.disk_bytes,
  n_files = excluded.n_files,
  n_downloaded = excluded.n_downloaded,
  n_packed = excluded.n_packed,
  complete = excluded.complete,
  full_snapshot = excluded.full_snapshot,
  updated_at = excluded.updated_at,
  pipeline_tag = coalesce(excluded.pipeline_tag, archives.pipeline_tag),
  library_name = coalesce(excluded.library_name, archives.library_name),
  update_available = case
    when archives.remote_sha is null or excluded.sha = archives.remote_sha then 0
    else archives.update_available
  end
