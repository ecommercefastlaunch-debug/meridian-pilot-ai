-- Rollback of 0018: removes the shared coverage record, the pending report runs and the observed report sizes.
-- No reporting data is lost: insights_daily and insights_window are untouched. After this rollback the older app code
-- tracks history by its own cursors again (sync_state.cursor.historySince), which this migration never changed.
-- The 'insights_history' attempt records are removed first so the older kind check can be restored.
-- Order: roll back newest first: this file, then 0017_down.sql.
begin;
drop table if exists insights_report_stats;
drop table if exists insights_report_runs;
drop table if exists insights_coverage;
delete from sync_state where kind = 'insights_history';
alter table sync_state drop constraint if exists sync_state_kind_check;
alter table sync_state add constraint sync_state_kind_check check (kind in
  ('structure','insights','insights_window','assets',
   'library_creatives','library_ads','library_images','library_videos','library_posts','library_history'));
delete from schema_migrations where name = '0018_insights_coverage.sql';
commit;
