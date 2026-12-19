-- Has anyone used this database before? (Sessions, archives, jobs or saved settings.)
-- Databases from before the sign_in_configured marker are judged by this instead.
select (
  exists (select 1 from sessions)
  or exists (select 1 from archives)
  or exists (select 1 from jobs)
  or exists (select 1 from settings where key not in ('sign_in_configured', 'env_password_hash'))
) = 1 as "used"
