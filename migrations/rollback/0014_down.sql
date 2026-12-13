-- Rollback of 0014: removes the per-account test amount and reserve from the standing authorizations.
-- The brand's autopilot_settings values were never changed by 0014, so nothing is restored there.
begin;
alter table cycle_authorizations drop column if exists test_daily_minor;
alter table cycle_authorizations drop column if exists reserve_minor;
delete from schema_migrations where name = '0014_finish_core.sql';
commit;
