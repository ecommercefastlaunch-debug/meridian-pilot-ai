-- Rollback of 0012: removes delegated routines and the "stop looking for new tests" switch.
begin;
drop table if exists assistant_routines cascade;
alter table autopilot_settings drop column if exists discovery_stopped_reason;
alter table autopilot_settings drop column if exists discovery_stopped;
alter table chat_actions drop column if exists ad_account_meta_id;
delete from schema_migrations where name = '0012_floating_assistant.sql';
commit;
