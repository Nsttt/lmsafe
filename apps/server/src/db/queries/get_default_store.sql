select id, name, path, is_default = 1 as "isDefault", created_at as "createdAt"
from stores
where is_default = 1
limit 1
