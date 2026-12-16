-- query: cron-jobs
-- purpose: Each scheduled job with its name, schedule and command, each sent only when it fits the field cap
-- min-server-version: 150000
-- page: single
-- deparse: false
-- params: field-cap
-- requires: cron.job (jobid, jobname, schedule, command, active)

select j.jobid as job_id,
  case when pg_catalog.octet_length(j.jobname) <= $1::pg_catalog.int4 then j.jobname end as job_name,
  case when pg_catalog.octet_length(j.schedule) <= $1::pg_catalog.int4 then j.schedule end as schedule,
  j.active as active,
  coalesce(
    pg_catalog.octet_length(j.command) > $1::pg_catalog.int4
    or pg_catalog.octet_length(j.jobname) > $1::pg_catalog.int4
    or pg_catalog.octet_length(j.schedule) > $1::pg_catalog.int4,
    false
  ) as over_cap,
  case when pg_catalog.octet_length(j.command) <= $1::pg_catalog.int4 then j.command end as command
from only cron.job j
order by j.jobid;
