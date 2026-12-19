select
  s.id,
  s.name,
  s.path,
  s.is_default = 1 as "isDefault",
  s.created_at as "createdAt",
  (select count(*) from archives a where a.store_id = s.id) as "nModels",
  (select coalesce(sum(a.size_bytes), 0) from archives a where a.store_id = s.id) as "usedBytes"
from stores s
order by s.is_default desc, s.name
