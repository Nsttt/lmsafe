select size, mtime_ms as "mtimeMs", algo, hash
from file_hashes
where repo_id = :repoId and path = :path
