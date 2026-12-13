-- Rollback of 0016: removes the organic inventory (sources, posts and their numbers) and Instagram reuse. The library rows a
-- Facebook post created or refreshed stay: the promotable listing owns them too. Instagram candidates, tests and launch rows
-- are removed first, and 'instagram' is taken out of every brand's creative sources, so the narrow checks hold again.
begin;
delete from schedule_items where source_ig_media_id is not null and video_id is null and source_post_id is null and source_creative_id is null;
delete from discovery_tests where source = 'instagram';
delete from discovery_candidates where source = 'instagram';
update autopilot_settings set creative_sources = array_remove(creative_sources, 'instagram') where 'instagram' = any(creative_sources);
alter table schedule_items drop constraint if exists schedule_items_media_source;
alter table schedule_items add constraint schedule_items_media_source check (video_id is not null or source_post_id is not null or source_creative_id is not null);
alter table schedule_items drop column if exists source_ig_media_id;
alter table discovery_tests drop constraint if exists discovery_tests_source_check;
alter table discovery_tests add constraint discovery_tests_source_check check (source in ('drive', 'post'));
alter table discovery_candidates drop constraint if exists discovery_candidates_source_check;
alter table discovery_candidates add constraint discovery_candidates_source_check check (source in ('drive', 'post'));
alter table autopilot_settings drop constraint if exists autopilot_settings_creative_sources_check;
alter table autopilot_settings add constraint autopilot_settings_creative_sources_check check (creative_sources <@ array['drive', 'posts']::text[]);
alter table discovery_candidates drop column if exists organic;
drop table if exists organic_numbers;
drop table if exists organic_posts;
drop table if exists organic_sources;
delete from schema_migrations where name = '0016_organic_inventory.sql';
commit;
