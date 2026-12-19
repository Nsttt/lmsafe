update archives
set last_checked = :now, remote_sha = :remoteSha, update_available = :updateAvailable
where repo_id = :repoId
