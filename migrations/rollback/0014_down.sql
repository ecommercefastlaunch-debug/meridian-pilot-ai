-- Rollback of 0014: removes the per-account test amount and reserve from the standing authorizations, and the test
-- lifecycle states and link (a scheduled or unknown test goes back to launching, as before 0014), the increase records and the
-- plans' revalidation time.
-- The brand's autopilot_settings values were never changed by 0014, so nothing is restored there.
begin;
drop table if exists increase_records;
alter table daily_plans drop column if exists revalidated_at;
alter table cycle_authorizations drop column if exists test_daily_minor;
alter table cycle_authorizations drop column if exists reserve_minor;
update discovery_tests set state = 'launching' where state in ('scheduled', 'unknown');
alter table discovery_tests drop constraint if exists discovery_tests_state_check;
alter table discovery_tests add constraint discovery_tests_state_check check (state in ('queued', 'launching', 'testing', 'awaiting_attribution', 'ready_to_scale',
  'inconclusive', 'stopped', 'scaling', 'failed', 'cancelled'));
alter table discovery_tests drop column if exists schedule_item_id;
delete from schema_migrations where name = '0014_finish_core.sql';
commit;
