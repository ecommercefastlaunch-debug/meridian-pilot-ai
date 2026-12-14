-- Rollback of 0017: removes the account activity log (entries and per-account state), the journal of Ads Pilot's own writes
-- (and its start per account), the review's edits label and the owner's switch for acting on the log. History is preserved: if any entry has already held something,
-- or any increase record says how its edits were checked, the rollback stops and changes nothing (keep migration 0017). Otherwise the stored entries are only a copy of Meta's
-- own log and are removed with their tables.
-- Order: roll back newest first: this file first, then 0016_down.sql.
begin;
do $$
declare held boolean := false;
begin
  if to_regclass('meta_activity') is not null then
    execute 'select exists (select 1 from meta_activity where applied_at is not null)' into held;
    if held then
      raise exception 'Edits outside Ads Pilot already held increases; this rollback would lose that history. Keep migration 0017.';
    end if;
  end if;
  if exists (select 1 from information_schema.columns where table_name = 'increase_records' and column_name = 'edits_checked') then
    execute 'select exists (select 1 from increase_records where edits_checked is not null)' into held;
    if held then
      raise exception 'Increase records say how their edits were checked; this rollback would lose that history. Keep migration 0017.';
    end if;
  end if;
end $$;
alter table increase_records drop column if exists edits_checked;
alter table autopilot_settings drop column if exists use_activity_log;
alter table autopilot_settings drop column if exists use_activity_log_since;
drop index if exists meta_objects_meta_id;
drop table if exists meta_activity_state;
drop table if exists meta_activity;
drop table if exists meta_journal_start;
drop table if exists meta_write_journal;
delete from schema_migrations where name = '0017_account_activity.sql';
commit;
