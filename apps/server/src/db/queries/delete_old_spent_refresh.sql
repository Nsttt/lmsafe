-- Past the refresh lifetime a spent token would have expired anyway.
delete from spent_refresh_tokens where spent_at < :before
