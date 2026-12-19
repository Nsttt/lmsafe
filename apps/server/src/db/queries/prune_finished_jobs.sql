delete from jobs
where status in ('done', 'error', 'retried', 'cancelled') and updated_at < :before
