-- Rollback of 0011: drops the 24/7 Autopilot tables. Run only after stopping Autopilot; it removes its history.
-- Batches made for discovery tests stay (their ads exist on Meta); they lose only the 'discovery' label.
begin;
drop table if exists skill_proposals, study_tactics, study_notes, study_videos, notion_outbox, notion_links,
  chat_actions, chat_messages, chat_threads, autopilot_decisions, discovery_tests, discovery_candidates,
  offer_economics, autopilot_settings, worker_leases cascade;
alter table schedule_batches drop constraint if exists schedule_batches_purpose_check;
update schedule_batches set purpose = null where purpose = 'discovery';
alter table schedule_batches add constraint schedule_batches_purpose_check check (purpose is null or purpose in ('reuse_post', 'audience_test'));
delete from schema_migrations where name = '0011_autopilot_24_7.sql';
commit;
