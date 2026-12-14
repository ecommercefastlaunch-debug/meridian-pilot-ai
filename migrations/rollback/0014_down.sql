-- Rollback of 0014: removes the per-account test amount and reserve from the standing authorizations, and the test
-- lifecycle states and link (a scheduled or unknown test goes back to launching, as before 0014), the increase records and the
-- plans' revalidation time.
-- Before the columns go, the brand settings get back the test amount and reserve of the brand's single active authorization
-- in the settings' currency (the previous build reads them there); with several, or another currency, they stay as they are.
-- Order: roll back newest first: 0017_down.sql, then 0016_down.sql, then 0015_down.sql, then this file.
-- History is preserved: while any increase record exists, or any test is scheduled or unknown, the rollback stops and changes
-- nothing (keep migration 0014).
begin;
do $$
begin
  if exists (select 1 from increase_records) or exists (select 1 from discovery_tests where state in ('scheduled', 'unknown')) then
    raise exception 'Increase records exist, or a test is scheduled or unknown; this rollback would lose them. Keep migration 0014.';
  end if;
end $$;
update autopilot_settings s
  set test_daily_minor = coalesce(ca.test_daily_minor, s.test_daily_minor), reserve_minor = coalesce(ca.reserve_minor, s.reserve_minor)
  from cycle_authorizations ca
  where ca.brand_id = s.brand_id and ca.revoked_at is null and (ca.expires_at is null or ca.expires_at > now()) and ca.currency = s.currency
    and (select count(*) from cycle_authorizations o where o.brand_id = s.brand_id and o.revoked_at is null and (o.expires_at is null or o.expires_at > now())) = 1;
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
