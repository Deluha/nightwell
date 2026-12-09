-- query: cron-jobs
-- purpose: Each scheduled job with its schedule and, when it fits the field cap, its command
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: field-cap
-- requires: cron.job (jobid, jobname, schedule, command, username, active)

select j.jobid as job_id,
  j.jobname as job_name,
  j.schedule as schedule,
  j.active as active,
  coalesce(pg_catalog.octet_length(j.command) > $1::pg_catalog.int4, false) as over_cap,
  case when pg_catalog.octet_length(j.command) <= $1::pg_catalog.int4 then j.command end as command
from cron.job j
order by j.jobid;
