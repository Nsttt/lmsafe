-- End every session of one sign-in method (e.g. OIDC after it is switched off).
delete from sessions where method = :method
