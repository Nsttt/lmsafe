delete from jobs
where status in ('done', 'error', 'retried', 'cancelled')
returning id
