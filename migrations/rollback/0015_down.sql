-- Rollback of 0015: removes the candidate key, source, version and calendar from the stored plan actions and the variant
-- from the candidates, and the audience and funnel from the tests. Plan actions keep their move id, asset and post, which the previous build reads.
begin;
alter table plan_actions drop column if exists candidate_key;
alter table plan_actions drop column if exists source_type;
alter table plan_actions drop column if exists source_ref;
alter table plan_actions drop column if exists asset_version;
alter table plan_actions drop column if exists end_at;
alter table plan_actions drop column if exists max_commitment_minor;
alter table plan_actions drop column if exists next_check_at;
alter table plan_actions drop column if exists hypothesis;
alter table plan_actions drop column if exists audience_ref;
alter table discovery_candidates drop column if exists variant_id;
alter table discovery_tests drop column if exists audience_ref;
alter table discovery_tests drop column if exists funnel;
delete from schema_migrations where name = '0015_candidate_calendar.sql';
commit;
