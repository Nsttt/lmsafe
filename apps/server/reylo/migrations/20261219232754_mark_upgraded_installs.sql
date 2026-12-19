-- Databases from 0.1 predate the sign_in_configured marker. Every one of them has
-- its default store (created on first start), while a brand-new database runs
-- its migrations before that store exists. Mark the existing ones, so first-run
-- password setup never opens on an install that was already in use.
insert into settings (key, value)
select 'sign_in_configured', 'upgraded'
where exists (select 1 from stores)
  and not exists (select 1 from settings where key = 'sign_in_configured');
