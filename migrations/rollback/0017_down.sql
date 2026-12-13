-- Rollback of 0017: removes the account activity log (entries and per-account state), the review's edits label and the
-- proposals' send time. History is preserved: if any entry has already held something, any increase record says how its
-- edits were checked, or any proposal records when it was sent, the rollback stops and changes nothing (keep migration 0017). Otherwise the stored entries are only a copy of Meta's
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
  if exists (select 1 from information_schema.columns where table_name = 'proposals' and column_name = 'dispatched_at') then
    execute 'select exists (select 1 from proposals where dispatched_at is not null)' into held;
    if held then
      raise exception 'Proposals record when they were sent to Meta; this rollback would lose that history. Keep migration 0017.';
    end if;
  end if;
end $$;
alter table proposals drop column if exists dispatched_at;
alter table increase_records drop column if exists edits_checked;
drop table if exists meta_activity_state;
drop table if exists meta_activity;
delete from schema_migrations where name = '0017_account_activity.sql';
commit;
