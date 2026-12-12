-- Rollback of 0013: removes the daily cycle tables and the study_videos additions.
-- The cutover (stopped routines, lowered policies, paused autopilot) is not undone: restart those deliberately.
begin;
drop table if exists plan_review_events cascade;
drop table if exists plan_actions cascade;
drop table if exists daily_plans cascade;
drop table if exists cycle_authorizations cascade;
drop table if exists cycle_runs cascade;
drop table if exists cycle_summaries cascade;
drop table if exists cycle_settings cascade;
drop table if exists research_runs cascade;
drop table if exists research_skips cascade;
drop table if exists skill_versions cascade;
drop function if exists plan_review_events_immutable();
alter table study_videos drop column if exists topic;
alter table study_videos drop column if exists source;
delete from schema_migrations where name = '0013_daily_cycle.sql';
commit;
