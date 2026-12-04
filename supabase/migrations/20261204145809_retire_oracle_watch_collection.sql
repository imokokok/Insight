-- Stop the Oracle Watch GitHub dispatcher without deleting its job metadata,
-- run history, or any application records.
do $retire_oracle_watch_collection$
declare
  v_job_id bigint;
begin
  select jobid
    into v_job_id
    from cron.job
   where jobname = 'github-dispatch-oracle-watch'
   order by jobid desc
   limit 1;

  if v_job_id is not null then
    perform cron.alter_job(job_id := v_job_id, active := false);
  end if;
end;
$retire_oracle_watch_collection$;
