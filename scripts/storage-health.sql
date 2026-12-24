/* Run with psql -X -v ON_ERROR_STOP=1 -f scripts/storage-health.sql.
   Aggregate observations only. Age is NOT permission to purge. */
begin transaction isolation level repeatable read read only;
set local statement_timeout = '10s';
set local time zone 'UTC';

select now() as observed_at, pg_database_size(current_database()) as db_bytes,
       (select count(*) from indus_task_assignments) as assignments,
       (select count(*) from indus_payrolls) as payrolls,
       (select count(*) from indus_client_bills) as bills,
       (select count(*) from indus_worker_digest_runs) as digest_runs,
       (select count(*) from indus_audit_log) as audit_rows,
       (select count(*) from indus_backup_runs) as backup_runs;

select relname, n_live_tup, n_dead_tup, pg_total_relation_size(relid) as disk_bytes,
       last_autovacuum::date as last_auto_vacuum
from pg_stat_user_tables where left(relname, 6) = 'indus_' order by disk_bytes desc;

select count(*) as sessions, count(*) filter (where expires_at <= now()) as expired,
       count(*) filter (where expires_at < now() - interval '1 day') as overdue,
       (select count(*) from indus_access_attempts where created_at < now() - interval '180 days') as old_attempts
from indus_sessions;

with policy as (
  select coalesce((select (data #>> '{settings,archive,retentionMonths}')::int
                   from indus_meta where key = 'application'), 12) as months
)
select months, count(*) as tasks, count(archived_at) as archived,
       count(*) filter (where archived_at < now() - make_interval(months => months)) as older_than_archive_window,
       count(*) filter (where nullif(data->>'trashedAt','') is not null) as trash,
       count(*) filter (where nullif(data->>'trashedAt','')::timestamptz < now() - interval '30 days') as trash_over_30d,
       sum(octet_length(data::text)) as task_json_bytes,
       sum(octet_length((data->'history')::text)) as log_bytes,
       sum(octet_length((data->'revisionHistory')::text)) as revision_bytes,
       max(jsonb_array_length(data->'history')) as longest_log
from indus_tasks cross join policy group by months;

select case when mime_type like 'video/%' then 'video'
            when mime_type like 'image/%' then 'image' else 'other' end as media_kind,
       count(*) as files, sum(byte_size) as declared_bytes, max(byte_size) as max_bytes
from indus_attachments group by 1 order by 1;

select field.key, octet_length(field.value::text) as json_bytes
from indus_meta m cross join lateral jsonb_each(m.data) field
where m.key = 'application' order by json_bytes desc limit 15;

select to_char(created_at,'YYYY-MM') as month, count(*) as runs,
       count(*) filter (where status = 'failed') as failed,
       count(*) filter (where data->>'cleanupStatus' = 'warning') as warnings,
       count(*) filter (where data #>> '{mediaCleanup,skipped}' = 'true') as skipped_gc,
       max((data->>'bytes')::bigint) as max_backup_bytes
from indus_backup_runs group by 1 order by 1 desc limit 12;

select finished_at, (data->>'bytes')::bigint as archive_bytes,
       jsonb_array_length(data #> '{driveRetention,kept}') as remote_slots,
       data #>> '{driveRetention,keptBytes}' as remote_bytes,
       jsonb_array_length(data #> '{localRetention,kept}') as local_slots,
       data #>> '{localRetention,keptBytes}' as local_bytes,
       coalesce(data #>> '{mediaIntegrity,status}','not checked') as media_integrity
from indus_backup_runs where status = 'success' order by finished_at desc nulls last limit 1;

rollback;
