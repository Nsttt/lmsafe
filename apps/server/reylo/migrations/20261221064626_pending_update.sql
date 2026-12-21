alter table archives add column pending_update text check (pending_update is null or json_valid(pending_update));
