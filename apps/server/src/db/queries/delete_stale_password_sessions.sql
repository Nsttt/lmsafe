-- Password sessions issued under a password that is no longer the current one
-- (rotated, replaced by LMSAFE_PASSWORD, or retired by switching to OIDC).
-- :credential is the current fingerprint, or '' when password sign-in is off.
delete from sessions where method = 'local' and (credential is null or credential != :credential)
