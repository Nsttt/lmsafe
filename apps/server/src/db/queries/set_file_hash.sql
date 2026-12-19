insert into file_hashes (repo_id, path, size, mtime_ms, algo, hash)
values (:repoId, :path, :size, :mtimeMs, :algo, :hash)
on conflict (repo_id, path) do update set
  size = excluded.size, mtime_ms = excluded.mtime_ms, algo = excluded.algo, hash = excluded.hash
