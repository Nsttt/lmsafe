select
  count(*) as "archives",
  coalesce(sum(complete), 0) as "completeArchives",
  coalesce(sum(update_available), 0) as "updatesAvailable",
  coalesce(sum(size_bytes), 0) as "storedBytes"
from archives
