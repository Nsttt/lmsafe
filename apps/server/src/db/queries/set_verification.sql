update archives
set bad_files = :badFiles, repair_attempted = :repairAttempted, verified_at = :verifiedAt
where repo_id = :repoId
