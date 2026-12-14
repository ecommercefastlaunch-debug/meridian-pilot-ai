-- Rollback of 0016: removes the organic inventory (sources, posts and their numbers) and Instagram reuse. The library rows a
-- Facebook post created or refreshed stay: the promotable listing owns them too. History is preserved: if any test, schedule
-- item or plan action references Instagram, the rollback stops and changes nothing (keep migration 0016). Otherwise only the
-- Instagram candidates (none has a test) are removed and 'instagram' is taken out of every brand's creative sources, so the
-- narrow checks hold again.
-- Order: roll back newest first: this file first, then 0015_down.sql, then 0014_down.sql. Run it once: it cannot be run
-- again (its check reads a column it removes); to repeat it, apply 0016 again first.
begin;
do $$
begin
  if exists (select 1 from discovery_tests where source = 'instagram')
    or exists (select 1 from schedule_items where source_ig_media_id is not null)
    or exists (select 1 from plan_actions where source_type = 'instagram' or candidate_key like 'instagram:%') then
    raise exception 'Instagram tests exist; this rollback would lose their history. Keep migration 0016.';
  end if;
end $$;
delete from discovery_candidates c where c.source = 'instagram' and not exists (select 1 from discovery_tests t where t.candidate_id = c.id);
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
